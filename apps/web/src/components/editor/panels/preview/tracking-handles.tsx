"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePreviewViewport } from "@/components/editor/panels/preview/preview-viewport";
import { useEditor } from "@/hooks/use-editor";
import { useElementSelection } from "@/hooks/timeline/element/use-element-selection";
import { getElementLocalTime } from "@/lib/animation";
import type { ElementAnimations } from "@/lib/animation/types";
import { useTrackingStore } from "@/lib/tracking/tracking-store";
import {
	appendTrackingHistory,
	removeTrackingHistory,
	trackingResultKey,
} from "@/lib/tracking/tracking-history";
import { bakeTrackingFromHostContext } from "@/lib/tracking/bake-tracking";
import {
	TrackingAutoBakeSession,
	type TrackingBakeApplyMode,
	type TrackingBakeTarget,
} from "@/lib/tracking/tracking-auto-bake-session";
import {
	isActiveRegionTrackingResult,
	normalizeTrackerUpdate,
} from "@/lib/tracking/tracking-update";
import {
	displayBoundsToTrackingOutline,
	displayPointToTrackingPoint,
	enclosingTrackingBounds,
	trackingBoundsToDisplayBounds,
	trackingPointToDisplayPoint,
	type Bounds as PanoramaTrackingBounds,
	type PanoramaTrackingMode,
	type PanoramaTrackingProjection,
} from "@/lib/tracking/panorama-tracking-projection";
import { resolvePanoramaSourceModel } from "@/lib/tracking/panorama-source-model";
import {
	resolveMovementParam,
	resolveMovementDiscreteParam,
} from "@/lib/movement/evaluator";
import {
	clampPanoramaProjection,
	readPanoramaFromParams,
} from "@rimecut/plugin-panorama/runtime";
import type { TrackerUpdate, TrackerSeed } from "@rimecut/tracking-contract";
import {
	resolveNormalTrackingFrameSize,
	TRACKING_FRAME_HEIGHT,
	TRACKING_FRAME_WIDTH,
} from "@/lib/tracking/tracking-frame-params";
import { observationDataAttributes } from "./tracking-observation";
import {
	isWorkerTrackingSession,
	type WorkerPanoramaPoseUpdate,
	type WorkerTrackingConfiguration,
} from "@/lib/headless/worker-adapter";
import type { MediaAsset } from "@/lib/media/types";
import { TICKS_PER_SECOND } from "@/lib/wasm";

const isRegionAlgorithm = (id: string) =>
	id === "yolov8n-track" || id === "custom-track";

interface TrackingMarker {
	id: string;
	position: { x: number; y: number };
	searchRadius: number;
	patternRadius: number;
	referenceFrame: number;
	color: string;
	locked: boolean;
}

interface TrackingRegion {
	id: string;
	bbox: { x: number; y: number; width: number; height: number };
	/** Perimeter of the drawn box in ERP tracking space. Rendered as a
	 * polygon so a tilted projection shows the true drawn extent instead of
	 * the widened AABB of `bbox`. `bbox` stays the YOLO/LK seed contract. */
	outline?: { x: number; y: number }[];
	referenceFrame: number;
	motionModel: "translation" | "affine" | "homography";
	color: string;
	locked: boolean;
	label?: string;
}

const MARKER_COLORS = [
	"#22c55e",
	"#3b82f6",
	"#f59e0b",
	"#ef4444",
	"#a855f7",
	"#06b6d4",
];
const CROSSHAIR_LEN = 12;
const MARKER_RADIUS = 6;
const SEARCH_RADIUS_PX = 25;
const HIT_RADIUS = 14;

function parseMarkers(value: unknown): TrackingMarker[] {
	if (typeof value !== "string") return [];
	try {
		return JSON.parse(value);
	} catch {
		return [];
	}
}

function parseRegions(value: unknown): TrackingRegion[] {
	if (typeof value !== "string") return [];
	try {
		return JSON.parse(value);
	} catch {
		return [];
	}
}

type OverlayPoint = { x: number; y: number };
type OverlayProjector = (nx: number, ny: number) => OverlayPoint | null;
type OverlayBoundsProjector = (
	bounds: PanoramaTrackingBounds,
) => PanoramaTrackingBounds | null;
type OverlayOutlineProjector = (
	outline: readonly { x: number; y: number }[],
) => OverlayPoint[] | null;

function readPanoramaTrackingMode(value: unknown): PanoramaTrackingMode {
	if (value === "little-planet" || value === "erp" || value === "avm") {
		return value;
	}
	return "little-planet";
}

/** Marker crosshair. Subscribes only to its own latest tracking result so an
 * inference tick re-renders this small subtree, not the whole overlay. */
const TrackingMarkerOverlay = memo(function TrackingMarkerOverlay({
	marker,
	elementId,
	isSelected,
	toOverlay,
}: {
	marker: TrackingMarker;
	elementId: string;
	isSelected: boolean;
	toOverlay: OverlayProjector;
}) {
	const latest = useTrackingStore(
		(s) => s.latestByMarker[trackingResultKey(elementId, marker.id)] ?? null,
	);
	if (latest) {
		if (latest.points.length === 0 || latest.points[0].status !== 0) {
			return null; // tracking lost this marker — hide the crosshair
		}
	}
	const pos =
		latest && latest.points.length > 0
			? { x: latest.points[0].x, y: latest.points[0].y }
			: marker.position;
	const ov = toOverlay(pos.x, pos.y);
	if (!ov) return null;
	const sx = ov.x;
	const sy = ov.y;
	const latestPoint = latest?.points[0];

	return (
		<g
			data-testid="tracking-marker"
			data-marker-id={marker.id}
			data-result-count={latest != null ? 1 : 0}
			data-latest-frame={latest?.frame}
			data-latest-x={latestPoint?.x}
			data-latest-y={latestPoint?.y}
		>
			<line
				x1={sx - CROSSHAIR_LEN}
				y1={sy}
				x2={sx + CROSSHAIR_LEN}
				y2={sy}
				stroke={marker.color}
				strokeWidth={1.5}
				strokeOpacity={0.9}
			/>
			<line
				x1={sx}
				y1={sy - CROSSHAIR_LEN}
				x2={sx}
				y2={sy + CROSSHAIR_LEN}
				stroke={marker.color}
				strokeWidth={1.5}
				strokeOpacity={0.9}
			/>
			<circle
				cx={sx}
				cy={sy}
				r={MARKER_RADIUS}
				fill={isSelected ? marker.color : "transparent"}
				stroke={marker.color}
				strokeWidth={isSelected ? 2 : 1.5}
				fillOpacity={isSelected ? 0.4 : 0}
			/>
			<rect
				x={sx - SEARCH_RADIUS_PX}
				y={sy - SEARCH_RADIUS_PX}
				width={SEARCH_RADIUS_PX * 2}
				height={SEARCH_RADIUS_PX * 2}
				fill="transparent"
				stroke={marker.color}
				strokeWidth={1}
				strokeDasharray="4 3"
				strokeOpacity={0.5}
			/>
			<text
				x={sx + CROSSHAIR_LEN + 4}
				y={sy - 4}
				fill={marker.color}
				fontSize={11}
				fontFamily="monospace"
				opacity={0.8}
			>
				{marker.id}
				{latest != null ? " ✓" : ""}
			</text>
		</g>
	);
});

const TrackingRegionOverlay = memo(function TrackingRegionOverlay({
	region,
	elementId,
	isSelected,
	isReidRelocking,
	toOverlayBounds,
	toOverlayOutline,
	seamPeriod,
}: {
	region: TrackingRegion;
	elementId: string;
	isSelected: boolean;
	isReidRelocking: boolean;
	toOverlayBounds: OverlayBoundsProjector;
	toOverlayOutline: OverlayOutlineProjector;
	/** Horizontal canvas period in overlay px for the wrapping ERP display
	 * mode: seam-crossing shapes render translated copies (clipped to the
	 * canvas) so both visible halves draw. `null` for non-periodic modes. */
	seamPeriod: number | null;
}) {
	const seamed = (content: React.ReactNode) =>
		seamPeriod === null ? (
			content
		) : (
			<>
				{content}
				<g clipPath="url(#tracking-seam-clip)">
					<g transform={`translate(${-seamPeriod},0)`}>{content}</g>
				</g>
				<g clipPath="url(#tracking-seam-clip)">
					<g transform={`translate(${seamPeriod},0)`}>{content}</g>
				</g>
			</>
		);
	const latestResult = useTrackingStore(
		(s) => s.latestByMarker[trackingResultKey(elementId, region.id)] ?? null,
	);
	const isTracked = isActiveRegionTrackingResult(latestResult);

	if (isTracked) {
		const [bx1, by1, bx2, by2] = latestResult.bbox;
		const bounds = toOverlayBounds({
			x: bx1,
			y: by1,
			width: bx2 - bx1,
			height: by2 - by1,
		});
		if (!bounds) return null;
		const cx = bounds.x + bounds.width / 2;
		const cy = bounds.y + bounds.height / 2;
		const label = isReidRelocking
			? null
			: (latestResult.classLabel ?? region.id);

		return (
			<g
				data-testid="tracking-region"
				data-region-id={region.id}
				data-result-count="1"
				data-latest-frame={latestResult.frame}
			>
				{seamed(
					<>
						<rect
							x={bounds.x}
							y={bounds.y}
							width={bounds.width}
							height={bounds.height}
							fill="transparent"
							stroke={region.color}
							strokeWidth={isSelected ? 2.5 : 2}
							strokeDasharray={isReidRelocking ? "6 3" : undefined}
							strokeOpacity={0.9}
						/>
						<line
							x1={cx - CROSSHAIR_LEN}
							y1={cy}
							x2={cx + CROSSHAIR_LEN}
							y2={cy}
							stroke={region.color}
							strokeWidth={1.5}
							strokeOpacity={0.7}
						/>
						<line
							x1={cx}
							y1={cy - CROSSHAIR_LEN}
							x2={cx}
							y2={cy + CROSSHAIR_LEN}
							stroke={region.color}
							strokeWidth={1.5}
							strokeOpacity={0.7}
						/>
						{label && (
							<>
								<rect
									x={bounds.x}
									y={bounds.y - 18}
									width={label.length * 7 + 8}
									height={16}
									fill={region.color}
									fillOpacity={0.8}
									rx={2}
								/>
								<text
									x={bounds.x + 4}
									y={bounds.y - 5}
									fill="white"
									fontSize={11}
									fontFamily="monospace"
								>
									{label}
								</text>
							</>
						)}
					</>,
				)}
			</g>
		);
	}

	// Static dashed ROI: prefer the drawn-perimeter outline (exact polygonal
	// back-projection — no AABB widening) and fall back to the bbox rect for
	// regions stored before the outline existed.
	const outline = region.outline ? toOverlayOutline(region.outline) : null;
	if (outline) {
		const labelPos = {
			x: Math.min(...outline.map((p) => p.x)),
			y: Math.min(...outline.map((p) => p.y)),
		};
		return (
			<g
				data-testid="tracking-region"
				data-region-id={region.id}
				data-result-count="0"
			>
				{seamed(
					<>
						<polygon
							points={outline.map((p) => `${p.x},${p.y}`).join(" ")}
							fill="transparent"
							stroke={region.color}
							strokeWidth={isSelected ? 2 : 1.5}
							strokeDasharray="6 3"
							strokeOpacity={0.8}
						/>
						<text
							x={labelPos.x + 4}
							y={labelPos.y - 4}
							fill={region.color}
							fontSize={11}
							fontFamily="monospace"
						>
							{region.id}
						</text>
					</>,
				)}
			</g>
		);
	}
	const bounds = toOverlayBounds(region.bbox);
	if (!bounds) return null;
	return (
		<g
			data-testid="tracking-region"
			data-region-id={region.id}
			data-result-count="0"
		>
			{seamed(
				<>
					<rect
						x={bounds.x}
						y={bounds.y}
						width={bounds.width}
						height={bounds.height}
						fill="transparent"
						stroke={region.color}
						strokeWidth={isSelected ? 2 : 1.5}
						strokeDasharray="6 3"
						strokeOpacity={0.8}
					/>
					<text
						x={bounds.x + 4}
						y={bounds.y - 4}
						fill={region.color}
						fontSize={11}
						fontFamily="monospace"
					>
						{region.id}
					</text>
				</>,
			)}
		</g>
	);
});

export function TrackingHandles() {
	const viewport = usePreviewViewport();
	const editor = useEditor();
	const { selectedElements } = useElementSelection();
	const isPlaying = useEditor((e) => e.playback.getIsPlaying());
	const mediaAssets = useEditor((e) => e.media.getAssets()) as MediaAsset[];
	// Imperative timeline reads below must refresh when the timeline changes
	// (marker/region deletion, param updates); without this subscription the
	// overlay renders stale lists and stale-closure writes resurrect deleted
	// targets.
	useEditor((e) => e.scenes.getActiveSceneOrNull());
	// Paused-only playhead read: while playing, the value is discarded by
	// consumers anyway (the rAF loop reads imperative refs), and subscribing
	// to every playhead change re-rendered this whole component per frame.
	const _pausedTrackingTime = useEditor((e) =>
		e.playback.getIsPlaying()
			? null
			: (e.playback.getCurrentTime() as unknown as number),
	);

	const [dragMarkerId, setDragMarkerId] = useState<string | null>(null);
	const activePointerIdRef = useRef<number | null>(null);
	const captureRef = useRef<{ element: HTMLElement; pointerId: number } | null>(
		null,
	);
	const dragStartMarkersRef = useRef<TrackingMarker[] | null>(null);
	const [regionDraw, setRegionDraw] = useState<{
		start: { x: number; y: number };
		current: { x: number; y: number };
	} | null>(null);
	const [selectedMarkerId, setSelectedMarkerId] = useState<string | null>(null);
	const [trackersReady, setTrackersReady] = useState(0);
	const trackingObservationRef = useRef({
		count: 0,
		frame: -1,
		x: Number.NaN,
		y: Number.NaN,
		status: -1,
	});
	const latestPoseRef = useRef<WorkerPanoramaPoseUpdate | null>(null);
	const [reidRelockingRegionIds, setReidRelockingRegionIds] = useState<
		Set<string>
	>(() => new Set());
	const [autoBakeSession] = useState(() => new TrackingAutoBakeSession());

	const selectedRef =
		selectedElements.length === 1 ? selectedElements[0] : null;
	const activeTrack = selectedRef
		? editor.timeline.getTrackById({ trackId: selectedRef.trackId })
		: null;
	const activeElement =
		activeTrack?.elements.find((e) => e.id === selectedRef?.elementId) ?? null;

	const params = (activeElement?.params ?? {}) as Record<
		string,
		number | string | boolean
	>;
	const markersValue = params["tracking.markersList"];
	const regionsValue = params["tracking.regionsList"];
	const markers = useMemo(() => parseMarkers(markersValue), [markersValue]);
	const regions = useMemo(() => parseRegions(regionsValue), [regionsValue]);
	const mediaId = (activeElement as unknown as Record<string, unknown>)
		?.mediaId as string | undefined;
	const mediaAsset = mediaAssets.find((a) => a.id === mediaId) ?? null;
	const fps = mediaAsset?.fps ?? 30;
	const isPanoramic = !!mediaAsset?.panoramic;
	const panoramaSourceModel = isPanoramic
		? resolvePanoramaSourceModel(mediaAsset)
		: undefined;
	const canvasSize = editor.project.getActive().settings.canvasSize;
	const normalTrackingSize = resolveNormalTrackingFrameSize(
		canvasSize.width,
		canvasSize.height,
	);
	const getPanoramaProjection = (): PanoramaTrackingProjection | null => {
		if (!isPanoramic || activeElement?.type !== "video") return null;
		const mode = readPanoramaTrackingMode(
			resolveMovementDiscreteParam({
				movements: activeElement.movements,
				propertyPath: "panorama.mode",
				localTime: Math.max(
					0,
					editor.playback.getCurrentTime() - activeElement.startTime,
				),
				fallbackValue: params["panorama.mode"] ?? "little-planet",
			}),
		);
		const localTime = getElementLocalTime({
			timelineTime: editor.playback.getCurrentTime(),
			elementStartTime: activeElement.startTime,
			elementDuration: activeElement.duration,
		});
		const defaults = readPanoramaFromParams({
			params: { ...params, "panorama.mode": mode },
			isPanoramic: true,
			allowOutOfDomainSphere: true,
		});
		if (!defaults) return null;
		const animations = activeElement.animations as
			| ElementAnimations
			| undefined;
		const readNumber = (
			axis: "fov" | "distortion" | "pan" | "tilt" | "roll" | "avmDistance",
			fallback: number,
		): number => {
			const param = params[`panorama.${axis}`];
			const paramValue =
				typeof param === "number" && Number.isFinite(param) ? param : fallback;
			const resolved = resolveMovementParam({
				movements: activeElement.movements,
				animations,
				propertyPath: `panorama.${axis}`,
				localTime,
				fallbackValue: paramValue,
			});
			return typeof resolved === "number" && Number.isFinite(resolved)
				? resolved
				: paramValue;
		};
		const clamped = clampPanoramaProjection({
			mode:
				mode === "little-planet" || mode === "erp" || mode === "avm"
					? mode
					: defaults.mode,
			fov: readNumber("fov", defaults.fov),
			distortion: readNumber("distortion", defaults.distortion),
			avmDistance: readNumber("avmDistance", defaults.avmDistance),
		});
		return {
			mode,
			fov: clamped.fov,
			distortion: clamped.distortion,
			pan: readNumber("pan", defaults.pan),
			tilt: readNumber("tilt", defaults.tilt),
			roll: readNumber("roll", defaults.roll),
			avmDistance: clamped.avmDistance ?? defaults.avmDistance,
			aspect: canvasSize.width / canvasSize.height,
			sourceModel: panoramaSourceModel ?? "equirectangular",
		};
	};

	const getCurrentFrame = () => {
		const ticks = editor.playback.getCurrentTime() as unknown as number;
		return Math.round((ticks / 120_000) * fps);
	};
	const selectedRefStable = useRef(selectedRef);
	selectedRefStable.current = selectedRef;
	const algorithmId = (params["tracking.model"] as string) ?? "lk";
	// Live mirrors: Worker callbacks run between renders and must not capture
	// marker/region state that can resurrect deleted targets.
	const markersRef = useRef(markers);
	markersRef.current = markers;
	const regionsRef = useRef(regions);
	regionsRef.current = regions;
	const paramsRef = useRef(params);
	paramsRef.current = params;
	const algorithmIdRef = useRef(algorithmId);
	algorithmIdRef.current = algorithmId;
	const activeTrackingTargetRef = useRef<TrackingBakeTarget | null>(null);
	const activeAlgorithmIdRef = useRef<string | null>(null);
	const lifecycleRevisionRef = useRef(0);
	const lifecycleTailRef = useRef<Promise<void>>(Promise.resolve());
	const applyModeValue = params["tracking.applyMode"];
	const applyMode: TrackingBakeApplyMode =
		applyModeValue === "scale" ||
		applyModeValue === "rotation" ||
		applyModeValue === "all"
			? applyModeValue
			: "position";
	const trackingTargetIds = useMemo(
		() => [...markers.map(({ id }) => id), ...regions.map(({ id }) => id)],
		[markers, regions],
	);
	const bakeAutoTrackingTarget = useCallback(
		(target: TrackingBakeTarget) => {
			bakeTrackingFromHostContext({
				editor: {
					timeline: {
						upsertKeyframes: (args) =>
							editor.timeline.upsertKeyframes(
								args as Parameters<typeof editor.timeline.upsertKeyframes>[0],
							),
					},
				},
				trackId: target.trackId,
				elementId: target.elementId,
				applyMode: target.applyMode,
				markerIds: target.markerIds ?? [],
				panoramaSourceModel: target.panoramaSourceModel,
				panoramaElement: target.panoramaElement,
			});
		},
		[editor],
	);

	// Serialize stop/switch/configure so the previous Worker's final step reaches
	// the persistent history before its session is baked.
	useEffect(() => {
		const session = editor.getHeadlessSession();
		if (!session || !isWorkerTrackingSession(session)) return;
		const nextTarget: TrackingBakeTarget | null =
			isPlaying && selectedRef && trackingTargetIds.length > 0
				? {
						trackId: selectedRef.trackId,
						elementId: selectedRef.elementId,
						applyMode,
						markerIds: trackingTargetIds,
						panoramaSourceModel,
						panoramaElement:
							activeElement?.type === "video" ? activeElement : undefined,
					}
				: null;
		const finalized = autoBakeSession.update({
			isPlaying,
			target: nextTarget,
		});
		const revision = ++lifecycleRevisionRef.current;
		const configuration: WorkerTrackingConfiguration | null =
			nextTarget && mediaAsset && activeElement
				? {
						elementId: activeElement.id,
						algorithm: algorithmId,
						mediaId: mediaAsset.id,
						canvasWidth: isPanoramic
							? TRACKING_FRAME_WIDTH
							: normalTrackingSize.width,
						canvasHeight: isPanoramic
							? TRACKING_FRAME_HEIGHT
							: normalTrackingSize.height,
						frameRate: fps,
						timelineTicksPerSecond: TICKS_PER_SECOND,
						panoramic: isPanoramic,
						targets: [
							...markers.map(
								(marker): TrackerSeed => ({
									targetId: marker.id,
									point: marker.position,
								}),
							),
							...regions.map(
								(region): TrackerSeed => ({
									targetId: region.id,
									bbox: region.bbox,
								}),
							),
						],
					}
				: null;

		lifecycleTailRef.current = lifecycleTailRef.current
			.catch(() => undefined)
			.then(async () => {
				if (finalized) {
					await session.disposeTracking();
					if (
						activeTrackingTargetRef.current?.trackId === finalized.trackId &&
						activeTrackingTargetRef.current.elementId === finalized.elementId
					) {
						activeTrackingTargetRef.current = null;
						activeAlgorithmIdRef.current = null;
					}
					bakeAutoTrackingTarget(finalized);
				}
				if (revision !== lifecycleRevisionRef.current) return;
				if (!configuration || !nextTarget) {
					if (!finalized) await session.disposeTracking();
					activeTrackingTargetRef.current = null;
					activeAlgorithmIdRef.current = null;
					return;
				}
				await session.configureTracking(configuration);
				if (revision !== lifecycleRevisionRef.current) return;
				activeTrackingTargetRef.current = nextTarget;
				activeAlgorithmIdRef.current = algorithmId;
				setTrackersReady((count) => count + 1);
			})
			.catch((error: unknown) =>
				console.error("[tracking] Worker tracking lifecycle failed:", error),
			);
	}, [
		activeElement,
		algorithmId,
		applyMode,
		autoBakeSession,
		bakeAutoTrackingTarget,
		editor,
		fps,
		isPanoramic,
		isPlaying,
		markers,
		mediaAsset,
		normalTrackingSize.height,
		normalTrackingSize.width,
		panoramaSourceModel,
		regions,
		selectedRef,
		trackingTargetIds,
	]);

	// Keep subscriptions alive across play -> pause. disposeTracking settles the
	// Worker before auto-Bake, so FIFO tail updates must still reach this listener.
	useEffect(() => {
		const session = editor.getHeadlessSession();
		if (!session || !isWorkerTrackingSession(session)) return;
		let closing = false;
		useTrackingStore.getState().setTracking(true);
		const poseSubscription = session.subscribePanoramaPose((update) => {
			latestPoseRef.current = update;
		});
		const subscription = session.subscribeTrackingUpdates(
			(updates: readonly TrackerUpdate[]) => {
				const target = activeTrackingTargetRef.current;
				if (!target) return;
				const validTargetIds = new Set(target.markerIds ?? []);
				const validUpdates = updates.filter((update) =>
					validTargetIds.has(update.targetId),
				);
				const lostIds: string[] = [];
				const canRelockLostTarget =
					activeAlgorithmIdRef.current === "custom-track";

				for (const update of validUpdates) {
					const normalized = normalizeTrackerUpdate(update);
					const points = normalized.result.points;
					trackingObservationRef.current = {
						count: trackingObservationRef.current.count + 1,
						frame: update.frame,
						x: points[0]?.x ?? update.bbox?.x ?? Number.NaN,
						y: points[0]?.y ?? update.bbox?.y ?? Number.NaN,
						status: normalized.lost ? -1 : (points[0]?.status ?? 0),
					};

					if (normalized.lost) {
						if (canRelockLostTarget) {
							if (!closing) {
								setReidRelockingRegionIds((ids) => {
									if (ids.has(update.targetId)) return ids;
									return new Set(ids).add(update.targetId);
								});
							}
							continue;
						}
						lostIds.push(update.targetId);
						useTrackingStore
							.getState()
							.removeResults(target.elementId, update.targetId);
						removeTrackingHistory(target.elementId, update.targetId);
						continue;
					}

					if (canRelockLostTarget && !closing) {
						setReidRelockingRegionIds((ids) => {
							if (!ids.has(update.targetId)) return ids;
							const next = new Set(ids);
							next.delete(update.targetId);
							return next;
						});
					}
					useTrackingStore
						.getState()
						.setLatestResult(
							target.elementId,
							update.targetId,
							normalized.result,
						);
					appendTrackingHistory(
						target.elementId,
						update.targetId,
						normalized.result,
						{ pose: latestPoseRef.current?.pose ?? null },
					);
				}

				if (lostIds.length > 0) {
					const track = editor.timeline.getTrackById({
						trackId: target.trackId,
					});
					const element = track?.elements.find(
						(candidate) => candidate.id === target.elementId,
					);
					const liveParams = (element?.params ?? {}) as Record<
						string,
						number | string | boolean
					> satisfies Record<string, unknown>;
					const liveMarkers = parseMarkers(liveParams["tracking.markersList"]);
					const remaining = liveMarkers.filter(
						(marker) => !lostIds.includes(marker.id),
					);
					if (remaining.length !== liveMarkers.length) {
						void editor.timeline
							.updateElements({
								updates: [
									{
										trackId: target.trackId,
										elementId: target.elementId,
										patch: {
											params: {
												...liveParams,
												"tracking.markersList": JSON.stringify(remaining),
												"tracking.markers": remaining.length,
											},
										},
									},
								],
							})
							.catch((error) =>
								console.error("Timeline mutation failed:", error),
							);
					}
				}
			},
		);
		return () => {
			closing = true;
			const finalized = autoBakeSession.finish();
			++lifecycleRevisionRef.current;
			lifecycleTailRef.current = lifecycleTailRef.current
				.catch(() => undefined)
				.then(async () => {
					await session.disposeTracking();
					if (finalized) bakeAutoTrackingTarget(finalized);
				})
				.finally(() => {
					poseSubscription.unsubscribe();
					subscription.unsubscribe();
					latestPoseRef.current = null;
					activeTrackingTargetRef.current = null;
					activeAlgorithmIdRef.current = null;
					useTrackingStore.getState().setTracking(false);
				});
		};
	}, [autoBakeSession, bakeAutoTrackingTarget, editor]);

	const updateParams = useCallback(
		(patch: Record<string, number | string | boolean>) => {
			if (!selectedRef) return;
			void editor.timeline
				.updateElements({
					updates: [
						{
							trackId: selectedRef.trackId,
							elementId: selectedRef.elementId,
							patch: { params: { ...params, ...patch } },
						},
					],
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[editor, selectedRef, params],
	);

	const releaseTrackingPointer = () => {
		const capture = captureRef.current;
		if (capture?.element.hasPointerCapture(capture.pointerId)) {
			capture.element.releasePointerCapture(capture.pointerId);
		}
		captureRef.current = null;
		activePointerIdRef.current = null;
	};

	const cancelTrackingGesture = () => {
		if (dragStartMarkersRef.current && selectedRef) {
			updateParams({
				"tracking.markersList": JSON.stringify(dragStartMarkersRef.current),
			});
		}
		dragStartMarkersRef.current = null;
		setDragMarkerId(null);
		setRegionDraw(null);
		releaseTrackingPointer();
	};

	if (!selectedRef || !activeElement) return null;

	const clientToDisplayNormalized = (
		clientX: number,
		clientY: number,
	): OverlayPoint | null => {
		const canvas = viewport.screenToCanvas({ clientX, clientY });
		if (!canvas) return null;
		const point = {
			x: canvas.x / canvasSize.width,
			y: canvas.y / canvasSize.height,
		};
		if (point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return null;
		return point;
	};

	const displayToTrackingPoint = (point: OverlayPoint): OverlayPoint | null => {
		const projection = getPanoramaProjection();
		return projection ? displayPointToTrackingPoint(point, projection) : point;
	};

	const clientToTrackingPoint = (
		clientX: number,
		clientY: number,
	): OverlayPoint | null => {
		const displayPoint = clientToDisplayNormalized(clientX, clientY);
		return displayPoint ? displayToTrackingPoint(displayPoint) : null;
	};

	const displayNormalizedToOverlay = (point: OverlayPoint): OverlayPoint =>
		viewport.canvasToOverlay({
			canvasX: point.x * canvasSize.width,
			canvasY: point.y * canvasSize.height,
		});

	const normalizedToOverlay: OverlayProjector = (nx, ny) => {
		const projection = getPanoramaProjection();
		const displayPoint = projection
			? trackingPointToDisplayPoint({ x: nx, y: ny }, projection)
			: { x: nx, y: ny };
		return displayPoint ? displayNormalizedToOverlay(displayPoint) : null;
	};

	const normalizedBoundsToOverlay: OverlayBoundsProjector = (bounds) => {
		const projection = getPanoramaProjection();
		const displayBounds = projection
			? trackingBoundsToDisplayBounds(bounds, projection)
			: bounds;
		if (!displayBounds) return null;
		const topLeft = displayNormalizedToOverlay(displayBounds);
		const bottomRight = displayNormalizedToOverlay({
			x: displayBounds.x + displayBounds.width,
			y: displayBounds.y + displayBounds.height,
		});
		return {
			x: topLeft.x,
			y: topLeft.y,
			width: bottomRight.x - topLeft.x,
			height: bottomRight.y - topLeft.y,
		};
	};

	const normalizedOutlineToOverlay: OverlayOutlineProjector = (outline) => {
		const projection = getPanoramaProjection();
		const points: OverlayPoint[] = [];
		for (const point of outline) {
			const displayPoint = projection
				? trackingPointToDisplayPoint(point, projection)
				: point;
			if (!displayPoint) continue;
			points.push(displayNormalizedToOverlay(displayPoint));
		}
		// A perimeter that back-projects entirely off the visible sphere
		// yields no drawable polygon.
		return points.length >= 3 ? points : null;
	};

	// Non-reactive read: hit-testing runs inside pointer events only, so it
	// must not re-render anything. Rendering subscribes per-marker instead.
	const getMarkerDisplayPos = (
		m: TrackingMarker,
	): { x: number; y: number } | null => {
		const latest =
			useTrackingStore.getState().latestByMarker[
				trackingResultKey(selectedRef.elementId, m.id)
			];
		if (latest) {
			if (latest.points.length > 0 && latest.points[0].status === 0) {
				return { x: latest.points[0].x, y: latest.points[0].y };
			}
			return null;
		}
		return m.position;
	};

	const findMarkerAt = (clientX: number, clientY: number) => {
		const previewEl = document.querySelector("[aria-label='Preview canvas']");
		const rect = previewEl?.getBoundingClientRect();
		if (!rect) return null;
		for (const m of markers) {
			const pos = getMarkerDisplayPos(m);
			if (!pos) continue;
			const ov = normalizedToOverlay(pos.x, pos.y);
			if (!ov) continue;
			const sx = ov.x + rect.left;
			const sy = ov.y + rect.top;
			const dx = clientX - sx;
			const dy = clientY - sy;
			if (dx * dx + dy * dy < HIT_RADIUS * HIT_RADIUS) return m;
		}
		return null;
	};

	const handlePointerDown = (event: React.PointerEvent) => {
		if (viewport.handlePanPointerDown({ event })) return;
		if (isPlaying) return;
		if (activePointerIdRef.current !== null) {
			if (activePointerIdRef.current !== event.pointerId)
				cancelTrackingGesture();
			return;
		}
		if (event.isPrimary === false) return;
		const captureTarget = event.currentTarget as HTMLElement;
		activePointerIdRef.current = event.pointerId;
		captureRef.current = { element: captureTarget, pointerId: event.pointerId };
		captureTarget.setPointerCapture(event.pointerId);

		const hit = findMarkerAt(event.clientX, event.clientY);
		if (hit) {
			setSelectedMarkerId(hit.id);
			if (!hit.locked) {
				setDragMarkerId(hit.id);
				dragStartMarkersRef.current = markers;
				(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
			}
			return;
		}

		const displayPoint = clientToDisplayNormalized(
			event.clientX,
			event.clientY,
		);
		if (!displayPoint) {
			releaseTrackingPointer();
			return;
		}
		setRegionDraw({ start: displayPoint, current: displayPoint });
	};

	const handlePointerMove = (event: React.PointerEvent) => {
		if (viewport.handlePanPointerMove({ event })) return;
		if (activePointerIdRef.current !== event.pointerId) return;

		if (dragMarkerId) {
			const trackingPoint = clientToTrackingPoint(event.clientX, event.clientY);
			if (!trackingPoint) return;
			const updated = markers.map((m) =>
				m.id === dragMarkerId ? { ...m, position: trackingPoint } : m,
			);
			updateParams({ "tracking.markersList": JSON.stringify(updated) });
			return;
		}

		if (regionDraw) {
			const displayPoint = clientToDisplayNormalized(
				event.clientX,
				event.clientY,
			);
			if (!displayPoint) return;
			setRegionDraw((prev) =>
				prev ? { ...prev, current: displayPoint } : null,
			);
		}
	};

	const handlePointerUp = (event: React.PointerEvent) => {
		if (viewport.handlePanPointerUp({ event })) return;
		if (activePointerIdRef.current !== event.pointerId) return;

		if (dragMarkerId) {
			setDragMarkerId(null);
			dragStartMarkersRef.current = null;
			releaseTrackingPointer();
			return;
		}

		if (regionDraw) {
			const { start, current } = regionDraw;
			const dx = Math.abs(current.x - start.x);
			const dy = Math.abs(current.y - start.y);
			const isLargeRegion = dx > 0.01 && dy > 0.01;

			if (isRegionAlgorithm(algorithmId)) {
				// YOLO / custom: convert the drawn preview rectangle into the
				// canonical tracking ERP space before seeding the provider.
				if (isLargeRegion) {
					const displayBounds = {
						x: Math.min(start.x, current.x),
						y: Math.min(start.y, current.y),
						width: dx,
						height: dy,
					};
					const projection = getPanoramaProjection();
					const outline = projection
						? displayBoundsToTrackingOutline(displayBounds, projection)
						: null;
					// The seed bbox stays an enclosing ERP AABB (unchanged
					// provider contract); the outline carries the exact drawn
					// perimeter so the overlay polygon does not widen.
					const bbox =
						outline !== null ? enclosingTrackingBounds(outline) : displayBounds;
					if (bbox) {
						const newRegion: TrackingRegion = {
							id: `Region ${regions.length + 1}`,
							bbox,
							...(outline ? { outline } : {}),
							referenceFrame: getCurrentFrame(),
							motionModel: "translation",
							color:
								MARKER_COLORS[
									(markers.length + regions.length) % MARKER_COLORS.length
								],
							locked: false,
						};
						updateParams({
							"tracking.regionsList": JSON.stringify([...regions, newRegion]),
							"tracking.regions": regions.length + 1,
						});
					}
				}
				// else: click ignored for YOLO (must drag a bbox)
			} else {
				// LK: only point marker (click)
				if (!isLargeRegion) {
					const trackingPoint = displayToTrackingPoint(start);
					if (trackingPoint) {
						const newMarker: TrackingMarker = {
							id: `Point ${markers.length + 1}`,
							position: trackingPoint,
							searchRadius: SEARCH_RADIUS_PX,
							patternRadius: 11,
							referenceFrame: getCurrentFrame(),
							color: MARKER_COLORS[markers.length % MARKER_COLORS.length],
							locked: false,
						};

						updateParams({
							"tracking.markersList": JSON.stringify([...markers, newMarker]),
							"tracking.markers": markers.length + 1,
						});
						setSelectedMarkerId(newMarker.id);
					}
				}
				// else: drag ignored for LK (must click a point)
			}
			setRegionDraw(null);
		}
		setRegionDraw(null);
		releaseTrackingPointer();
	};

	const handlePointerCancel = (event: React.PointerEvent) => {
		if (viewport.handlePanPointerUp({ event })) return;
		if (activePointerIdRef.current !== event.pointerId) return;
		cancelTrackingGesture();
	};

	const handleLostPointerCapture = (event: React.PointerEvent) => {
		if (activePointerIdRef.current !== event.pointerId) return;
		cancelTrackingGesture();
	};

	const renderMarker = (m: TrackingMarker) => (
		<TrackingMarkerOverlay
			key={m.id}
			marker={m}
			elementId={selectedRef.elementId}
			isSelected={selectedMarkerId === m.id}
			toOverlay={normalizedToOverlay}
		/>
	);

	// ERP display wraps horizontally: the canvas x axis is a circle whose
	// period is the full canvas width in overlay px. Seam-crossing region
	// shapes need ±period translated copies clipped to the canvas so both
	// visible halves draw; every other panorama mode has a bounded viewport
	// and needs none.
	const canvasTopLeft = viewport.canvasToOverlay({
		canvasX: 0,
		canvasY: 0,
	});
	const canvasBottomRight = viewport.canvasToOverlay({
		canvasX: canvasSize.width,
		canvasY: canvasSize.height,
	});
	const seamPeriod =
		getPanoramaProjection()?.mode === "erp"
			? canvasBottomRight.x - canvasTopLeft.x
			: null;
	const renderRegion = (r: TrackingRegion) => (
		<TrackingRegionOverlay
			key={r.id}
			region={r}
			elementId={selectedRef.elementId}
			isSelected={selectedMarkerId === r.id}
			isReidRelocking={reidRelockingRegionIds.has(r.id)}
			toOverlayBounds={normalizedBoundsToOverlay}
			toOverlayOutline={normalizedOutlineToOverlay}
			seamPeriod={seamPeriod}
		/>
	);

	const renderRegionDraw = () => {
		if (!regionDraw) return null;
		const topLeft = displayNormalizedToOverlay({
			x: Math.min(regionDraw.start.x, regionDraw.current.x),
			y: Math.min(regionDraw.start.y, regionDraw.current.y),
		});
		const bottomRight = displayNormalizedToOverlay({
			x: Math.max(regionDraw.start.x, regionDraw.current.x),
			y: Math.max(regionDraw.start.y, regionDraw.current.y),
		});
		return (
			<rect
				x={topLeft.x}
				y={topLeft.y}
				width={bottomRight.x - topLeft.x}
				height={bottomRight.y - topLeft.y}
				fill="rgba(59, 130, 246, 0.1)"
				stroke="#3b82f6"
				strokeWidth={1.5}
				strokeDasharray="6 3"
			/>
		);
	};

	return (
		<>
			<div
				data-testid="tracking-overlay"
				data-tracking-observation-count={trackingObservationRef.current.count}
				{...observationDataAttributes(trackingObservationRef.current)}
				data-trackers-ready={trackersReady}
				className="absolute inset-0 pointer-events-auto"
				style={{ cursor: isPlaying ? "default" : "crosshair" }}
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={handlePointerUp}
				onPointerCancel={handlePointerCancel}
				onLostPointerCapture={handleLostPointerCapture}
			/>
			<svg
				className="absolute inset-0 overflow-visible pointer-events-none"
				aria-hidden="true"
			>
				<defs>
					<clipPath id="tracking-seam-clip">
						<rect
							x={canvasTopLeft.x}
							y={canvasTopLeft.y}
							width={canvasBottomRight.x - canvasTopLeft.x}
							height={canvasBottomRight.y - canvasTopLeft.y}
						/>
					</clipPath>
				</defs>
				{regions.map(renderRegion)}
				{markers.map(renderMarker)}
				{renderRegionDraw()}
			</svg>
		</>
	);
}
