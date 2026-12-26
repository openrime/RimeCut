"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import maplibregl, {
	type LngLatBoundsLike,
	type Map as MapLibreMap,
	type Marker,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {
	loadGpsTrack,
	loadQuaternions,
	loadTelemetryMeta,
	type GpsTimeBase,
	type GpsPoint,
} from "@rimecut/media-telemetry";
import type { PropertyTabContext } from "@rimecut/api/react";
import { usePluginHost, type CameraViewDirection } from "@rimecut/api";

import { useMapViewStore } from "../map-view-store";
import { resolveBasemapStyle } from "../basemap-catalog";
import { useMapViewT } from "../use-map-view-t";
import {
	projectTrack,
	filterTrackByDop,
	computeAverageDop,
	resolvePositionMarker,
	toGeoJsonLine,
	bboxToLngLatBounds,
	type ProjectedTrack,
} from "../track-projection";
import {
	projectHeading,
	computeNorthOffset,
	type ProjectedHeading,
} from "../heading-track";
import { useCurrentPosition } from "./use-current-position";
import { useCurrentHeading } from "./use-current-heading";
import { createHeadingMarker, type HeadingMarker } from "./heading-marker";
import CanvasFallback from "./canvas-fallback";

const TRACK_SOURCE_ID = "map-view-track";
const TRACK_LAYER_ID = "map-view-track-line";

interface MapLibreViewProps {
	ctx: PropertyTabContext;
	mediaAssetId: string;
}

type LoadErrorState =
	| { readonly kind: "empty" }
	| { readonly kind: "failed"; readonly error: string };

type BasemapUnavailableState =
	| { readonly kind: "init_failed"; readonly error: string }
	| { readonly kind: "unreachable"; readonly error: string }
	| { readonly kind: "timeout" };

export default function MapLibreView({ ctx, mediaAssetId }: MapLibreViewProps) {
	const host = usePluginHost();
	const t = useMapViewT();
	const panoramic = typeof ctx.element.params["panorama.mode"] === "string";
	const [outputView, setOutputView] = useState<CameraViewDirection | null>(
		null,
	);
	const containerRef = useRef<HTMLDivElement | null>(null);
	const mapRef = useRef<MapLibreMap | null>(null);
	const markerRef = useRef<Marker | null>(null);
	const headingMarkerRef = useRef<HeadingMarker | null>(null);
	const [rawGps, setRawGps] = useState<readonly GpsPoint[] | null>(null);
	const [gpsTimeBase, setGpsTimeBase] = useState<GpsTimeBase | undefined>(
		undefined,
	);
	const [heading, setHeading] = useState<ProjectedHeading | null>(null);
	const [loadError, setLoadError] = useState<LoadErrorState | null>(null);
	const [basemapUnavailable, setBasemapUnavailable] =
		useState<BasemapUnavailableState | null>(null);

	const basemapId = useMapViewStore((s) => s.basemapId);
	const followPlayhead = useMapViewStore((s) => s.followPlayhead);
	const setFollowPlayhead = useMapViewStore((s) => s.setFollowPlayhead);
	const showHeading = useMapViewStore((s) => s.showHeading);
	const maxDop = useMapViewStore((s) => s.maxDop);

	// ── Load the GPS track ────────────────────────────────────────────────
	// Load the selected asset's track while the map tab is mounted.
	useEffect(() => {
		let cancelled = false;
		setRawGps(null);
		setHeading(null);
		setGpsTimeBase(undefined);
		setLoadError(null);
		Promise.all([
			loadGpsTrack(mediaAssetId),
			loadQuaternions(mediaAssetId),
			loadTelemetryMeta(mediaAssetId),
		])
			.then(([points, quats, meta]) => {
				if (cancelled) return;
				if (!points || points.length === 0) {
					setLoadError({ kind: "empty" });
					return;
				}
				setRawGps(points);
				setGpsTimeBase(meta?.gpsTimeBase);
				// Quaternions are optional. Cameras that lack an IMU
				// track (Insta360 One R at some firmwares, old GoPro
				// HERO5/6) still get a map with a position dot; the
				// heading cone just stays hidden.
				//
				// Quaternion timestamps are relative to video start, unlike GNSS epoch timestamps.
				// Keep their source offset instead of stretching the sequence to clip progress.
				if (quats && quats.length > 0) {
					setHeading(projectHeading(quats, 0));
				}
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				const msg = err instanceof Error ? err.message : String(err);
				setLoadError({ kind: "failed", error: msg });
			});
		return () => {
			cancelled = true;
		};
	}, [mediaAssetId]);

	// ── Project on demand ────────────────────────────────────────────────
	// `fullTrack` always uses every accepted GPS sample — it is the
	// single source of truth for marker position, heading, fitBounds,
	// and north-offset calibration. DOP filtering must NOT affect the
	// playhead ↔ marker correspondence: GPS is ≈1 Hz and each sample
	// maps 1:1 to a video second. Removing high-DOP points from the
	// position track leaves temporal gaps where `sampleAtLocalTime`
	// clamps to the nearest remaining sample, breaking sync.
	//
	// `displayTrack` applies the user's DOP threshold and is used ONLY
	// for the GeoJSON track line drawn on the map — a visual quality
	// filter, not a temporal one. When the DOP filter rejects every
	// sample, `displayTrack` falls back to `fullTrack` so the line
	// remains visible.
	const fullTrack = useMemo<ProjectedTrack | null>(() => {
		if (!rawGps) return null;
		try {
			return projectTrack(rawGps, { timeBase: gpsTimeBase });
		} catch {
			return null;
		}
	}, [rawGps, gpsTimeBase]);

	// ── Rendered panorama view direction ─────────────────────────────────
	// Non-panoramic clips keep the quaternion heading path untouched. For
	// panorama elements the host computes the direction actually presented
	// by the renderer (gyro correction + pan/tilt/roll/fov, including live
	// preview overrides). The reference sample is the first acquired GPS
	// fix so north calibration lines up with the fusion origin.
	useEffect(() => {
		if (!panoramic) return;
		const update = () => {
			try {
				setOutputView(
					host.editor.getCameraViewDirection?.(
						ctx,
						host.editor.playback.getCurrentTime(),
						(fullTrack?.samples.find((sample) => sample.isAcquired)?.t_ticks ??
							0) / 0.12,
					) ?? null,
				);
			} catch {
				setOutputView(null);
			}
		};
		update();
		const offUpdate = host.editor.playback.onUpdate(update);
		const offSeek = host.editor.playback.onSeek(update);
		const offTimeline = host.editor.timeline.subscribe(update);
		const offPresentation = host.editor.subscribeCameraView?.(update);
		window.addEventListener("rimecut-stabilization-updated", update);
		return () => {
			offUpdate();
			offSeek();
			offTimeline();
			offPresentation?.();
			window.removeEventListener("rimecut-stabilization-updated", update);
		};
	}, [host.editor, ctx, panoramic, fullTrack]);

	const displayTrack = useMemo<ProjectedTrack | null>(() => {
		if (!fullTrack) return null;
		if (maxDop === "off") return fullTrack;
		// Resolve `auto` to the clip's average PDOP among samples that
		// carry one — mirrors gfplayer's `getValidDopThreshold`. When
		// no sample has DOP (GPS5, CAMM, Insta360), average is
		// undefined; `filterTrackByDop` treats undefined as "no gate"
		// and returns fullTrack unchanged.
		const threshold = maxDop === "auto" ? computeAverageDop(fullTrack) : maxDop;
		return filterTrackByDop(fullTrack, threshold) ?? fullTrack;
	}, [fullTrack, maxDop]);

	// ── Compute the north-alignment offset ───────────────────────────────
	// Depends on both tracks. Deriving it once at load lets playback
	// apply a single scalar addition per frame instead of re-running
	// the calibration on every rAF. Panorama clips calibrate against the
	// renderer's origin heading (the gravity-aligned fusion frame) rather
	// than quaternion yaw; `confident: false` means the map shows a
	// view-relative heading instead of pretending to know north.
	const northCalibration = useMemo(() => {
		if (!fullTrack) return { offsetRad: 0, confident: false };
		if (panoramic) {
			if (outputView?.originHeadingRad == null)
				return { offsetRad: 0, confident: false };
			return computeNorthOffset(fullTrack, {
				originUs: 0,
				samples: [{ t_ticks: 0, yawRad: outputView.originHeadingRad }],
			});
		}
		return heading
			? computeNorthOffset(fullTrack, heading)
			: { offsetRad: 0, confident: false };
	}, [fullTrack, heading, panoramic, outputView?.originHeadingRad]);
	const northOffsetRad = northCalibration.offsetRad;
	const initialViewRef = useRef({ basemapId, displayTrack });
	initialViewRef.current = { basemapId, displayTrack };

	// ── Initialize MapLibre ──────────────────────────────────────────────
	// Only after the track lands: we need `bbox` for the first `fitBounds`
	// and empty-state avoidance keeps MapLibre from doing a full base-layer
	// paint we'd immediately discard.
	//
	// Bounds come from `displayTrack` (DOP-filtered) when available so an
	// isolated bad-DOP outlier can't stretch the initial view to the wrong
	// region. `fullTrack` stays the marker's source of truth; `bbox` is a
	// display-only property.
	useEffect(() => {
		if (!fullTrack || !containerRef.current) return;
		const initialView = initialViewRef.current;

		// Guard against degenerate bbox (all points collapse to one
		// location, or all points invalid). MapLibre's `fitBounds` with a
		// zero-area box zooms to maxZoom and can null-crash deep in style
		// evaluation. Fall back to `center + zoom` on a stationary track.
		const bbox = (initialView.displayTrack ?? fullTrack).bbox;
		const latSpan = bbox.maxLat - bbox.minLat;
		const lonSpan = bbox.maxLon - bbox.minLon;
		const isDegenerate =
			!Number.isFinite(latSpan) ||
			!Number.isFinite(lonSpan) ||
			(Math.abs(latSpan) < 1e-6 && Math.abs(lonSpan) < 1e-6);

		let map: MapLibreMap;
		try {
			map = new maplibregl.Map({
				container: containerRef.current,
				style: resolveBasemapStyle(initialView.basemapId),
				...(isDegenerate
					? {
							center: [
								(bbox.minLon + bbox.maxLon) / 2,
								(bbox.minLat + bbox.maxLat) / 2,
							] as [number, number],
							zoom: 13,
						}
					: {
							bounds: bboxToLngLatBounds(bbox) as LngLatBoundsLike,
							fitBoundsOptions: { padding: 24, maxZoom: 15 },
						}),
				attributionControl: { compact: true },
				// MapLibre defaults enable: dragPan, scrollZoom, boxZoom, dblclickZoom,
				// dragRotate, keyboard, touchZoomRotate. Matches design §7.2.
			});
		} catch (err) {
			console.warn("[map-view] MapLibre construction failed:", err);
			setBasemapUnavailable({
				kind: "init_failed",
				error: err instanceof Error ? err.message : String(err),
			});
			return;
		}
		mapRef.current = map;

		// Drag flips followPlayhead off — otherwise the marker easeTo would
		// yank the map back and the user could never freely inspect.
		// Only user-originated gestures matter: our own `easeTo` calls with
		// `originalEvent: undefined` are ignored automatically because we
		// gate on `e.originalEvent`.
		const onDragStart = (e: { originalEvent?: unknown }) => {
			if (e.originalEvent) setFollowPlayhead(false);
		};
		map.on("dragstart", onDragStart);

		// After style + first-source load, drop in the track layer.
		const onStyleLoad = () => {
			if (!mapRef.current) return;
			if (!mapRef.current.getSource(TRACK_SOURCE_ID)) {
				mapRef.current.addSource(TRACK_SOURCE_ID, {
					type: "geojson",
					data: toGeoJsonLine(initialView.displayTrack ?? fullTrack),
				});
				mapRef.current.addLayer({
					id: TRACK_LAYER_ID,
					type: "line",
					source: TRACK_SOURCE_ID,
					paint: {
						"line-color": "#2f7bff",
						"line-width": 3,
						"line-opacity": 0.9,
					},
					layout: {
						"line-cap": "round",
						"line-join": "round",
					},
				});
			}
		};
		map.on("load", onStyleLoad);

		// Escalation watchdog: if MapLibre can't reach the style JSON or
		// tiles within LOAD_TIMEOUT_MS, fall back to canvas. Also cover
		// the explicit `error` event because MapLibre reports source
		// failures (401/403/CORS) that way rather than as thrown Errors.
		const LOAD_TIMEOUT_MS = 8_000;
		let hasLoaded = false;
		const onLoad = () => {
			hasLoaded = true;
		};
		map.on("load", onLoad);

		const onMapError = (
			evt: { error?: { message?: string } } & Record<string, unknown>,
		) => {
			// Only escalate on style/source-load errors, not runtime tile
			// misses (individual tile 404s are non-fatal — the visible
			// area just has a hole and MapLibre keeps working).
			const raw = evt as unknown as { error?: { message?: string } };
			const msg = raw.error?.message ?? "";
			if (/style|source|failed to fetch|network/i.test(msg)) {
				setBasemapUnavailable({
					kind: "unreachable",
					error: msg.slice(0, 80).trim(),
				});
			}
		};
		map.on("error", onMapError);

		const timeoutId = window.setTimeout(() => {
			if (!hasLoaded) {
				setBasemapUnavailable({ kind: "timeout" });
			}
		}, LOAD_TIMEOUT_MS);

		// Marker starts at the first sample so the initial paint isn't blank
		// — except when that sample is not a valid current-position fix: a
		// delayed source-video start (first sample after t=0) or an unlocked
		// first row would park the pip at a future position / Null Island
		// for a frame before the position effect hides it. Start hidden in
		// those cases; the position effect reveals it on the first valid
		// sample (including after a backwards seek out of the fix window).
		const first = fullTrack.samples[0];
		const marker = createHeadingMarker();
		headingMarkerRef.current = marker;
		markerRef.current = new maplibregl.Marker({ element: marker.root })
			.setLngLat([first.lon, first.lat])
			.addTo(map);
		if (first.t_ticks > 0 || !first.isAcquired) {
			marker.root.style.display = "none";
		}

		// Container width/height are often not final at effect time (parent
		// flex, hidden panels, delayed layout). Without an explicit resize
		// MapLibre latches onto the initial dimensions — sometimes zero,
		// producing a blank canvas even though the map object exists.
		// A `ResizeObserver` covers every subsequent parent-driven reflow.
		const containerEl = containerRef.current;
		let resizeObs: ResizeObserver | null = null;
		if (containerEl) {
			// Run once after this microtask so the browser has committed layout.
			queueMicrotask(() => mapRef.current?.resize());
			resizeObs = new ResizeObserver(() => mapRef.current?.resize());
			resizeObs.observe(containerEl);
		}

		return () => {
			window.clearTimeout(timeoutId);
			resizeObs?.disconnect();
			markerRef.current?.remove();
			markerRef.current = null;
			headingMarkerRef.current = null;
			map.off("dragstart", onDragStart);
			map.off("load", onLoad);
			map.off("error", onMapError);
			map.remove();
			mapRef.current = null;
		};
	}, [fullTrack, setFollowPlayhead]);
	// `basemapId` deliberately not in the deps: we handle style changes
	// via the dedicated effect below to avoid tearing down the whole map
	// on every basemap swap.

	// ── React to basemap changes ────────────────────────────────────────
	useEffect(() => {
		const map = mapRef.current;
		if (!map || !fullTrack) return;

		let cancelled = false;
		// Re-add the track after the new style finishes loading — a
		// `setStyle` drops all custom sources/layers by default.
		const restoreTrack = () => {
			if (cancelled || !mapRef.current) return;
			if (!mapRef.current.getSource(TRACK_SOURCE_ID)) {
				mapRef.current.addSource(TRACK_SOURCE_ID, {
					type: "geojson",
					data: toGeoJsonLine(displayTrack ?? fullTrack),
				});
				mapRef.current.addLayer({
					id: TRACK_LAYER_ID,
					type: "line",
					source: TRACK_SOURCE_ID,
					paint: {
						"line-color": "#2f7bff",
						"line-width": 3,
						"line-opacity": 0.9,
					},
					layout: { "line-cap": "round", "line-join": "round" },
				});
			}
			map.off("styledata", restoreTrack);
		};

		map.on("styledata", restoreTrack);
		map.setStyle(resolveBasemapStyle(basemapId));

		return () => {
			cancelled = true;
			map.off("styledata", restoreTrack);
		};
	}, [basemapId, displayTrack, fullTrack]);

	// ── Update track line when DOP filter changes ────────────────────────
	// The map init effect depends on `fullTrack` (stable), so changing the
	// DOP picker doesn't re-create the map. Instead, this light effect
	// swaps the GeoJSON source data in-place.
	useEffect(() => {
		const map = mapRef.current;
		if (!map || !fullTrack) return;
		const src = map.getSource(TRACK_SOURCE_ID) as
			| maplibregl.GeoJSONSource
			| undefined;
		if (src) {
			src.setData(toGeoJsonLine(displayTrack ?? fullTrack));
		}
		// Re-fit to the filtered bbox so DOP outliers stop stretching the
		// view. Skip when the user has been panning manually
		// (`followPlayhead === false`) — respecting their inspection.
		// Also skip when the filtered bbox is degenerate.
		if (!followPlayhead) return;
		const bbox = (displayTrack ?? fullTrack).bbox;
		const latSpan = bbox.maxLat - bbox.minLat;
		const lonSpan = bbox.maxLon - bbox.minLon;
		if (
			!Number.isFinite(latSpan) ||
			!Number.isFinite(lonSpan) ||
			(Math.abs(latSpan) < 1e-6 && Math.abs(lonSpan) < 1e-6)
		) {
			return;
		}
		map.fitBounds(bboxToLngLatBounds(bbox) as LngLatBoundsLike, {
			padding: 24,
			maxZoom: 15,
			duration: 200,
		});
	}, [displayTrack, fullTrack, followPlayhead]);

	// ── Playhead-driven marker updates ───────────────────────────────────
	const currentSample = useCurrentPosition(fullTrack, ctx);
	const currentYawRad = useCurrentHeading(heading, ctx);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the map-init effect (keyed on fullTrack) recreates the MapLibre marker element; keeping fullTrack here reapplies visibility/position to the new element even when the sampled position is unchanged.
	useEffect(() => {
		const marker = markerRef.current;
		if (!marker) return;
		const placement = resolvePositionMarker(currentSample);
		const element = marker.getElement();
		// A source-video timeline plays before its first GPS fix (delayed
		// start) and a backwards seek can re-enter that window. Hide the
		// pip in both directions instead of leaving it parked at a stale
		// or future position; a valid sample restores it immediately.
		if (!placement.visible) {
			element.style.display = "none";
			return;
		}
		element.style.display = "";
		marker.setLngLat([placement.lon, placement.lat]);
		if (followPlayhead) {
			mapRef.current?.easeTo({
				center: [placement.lon, placement.lat],
				duration: 120,
			});
		}
		// `fullTrack` is a dependency because the map-init effect recreates
		// the MapLibre marker (and its DOM element) on every track change;
		// the new element carries only its creation defaults until this
		// effect reapplies the current visibility/position.
	}, [currentSample, followPlayhead, fullTrack]);

	// Rotate the heading cone. Handled in its own effect (not folded
	// into the position update above) so a yaw change without a lat/lon
	// change — the camera panning while stationary — still repaints.
	// `fullTrack` is a dependency because the map-init effect (declared
	// above, same dep) recreates the MapLibre marker from scratch whenever
	// the track changes: a fresh marker starts at the default FOV and
	// visible rotor, so this effect MUST re-apply the current FOV,
	// visibility and yaw to it even when every heading input is unchanged.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a recreated marker (map-init effect keyed on fullTrack) must receive the current FOV/visibility/yaw even when every heading input is unchanged.
	useEffect(() => {
		const m = headingMarkerRef.current;
		if (!m) return;
		const direction = panoramic
			? (outputView?.headingRad ?? null)
			: currentYawRad;
		const apply = () => {
			m.setHeadingVisible(showHeading && direction !== null);
			if (direction !== null)
				m.setYawRad(
					direction +
						northOffsetRad -
						((mapRef.current?.getBearing() ?? 0) * Math.PI) / 180,
				);
		};
		m.setFovDeg(panoramic ? (outputView?.fovDeg ?? 360) : 122);
		m.root.title = panoramic
			? northCalibration.confident
				? t("plugin.map-view.heading.tooltip_panoramic_north_inferred")
				: t("plugin.map-view.heading.tooltip_panoramic_relative")
			: t("plugin.map-view.heading.tooltip_camera");
		apply();
		mapRef.current?.on("rotate", apply);
		return () => {
			mapRef.current?.off("rotate", apply);
		};
	}, [
		fullTrack,
		currentYawRad,
		northOffsetRad,
		showHeading,
		panoramic,
		outputView,
		northCalibration.confident,
		t,
	]);
	// ── Status line under the map ───────────────────────────────────────
	const status = useMemo(() => {
		if (!currentSample) return null;
		const speed =
			currentSample.speedMps !== undefined
				? `${(currentSample.speedMps * 3.6).toFixed(1)} km/h`
				: null;
		return {
			latlon: `${currentSample.lat.toFixed(5)}, ${currentSample.lon.toFixed(5)}`,
			alt: `${Math.round(currentSample.alt)} m`,
			speed,
		};
	}, [currentSample]);

	if (loadError) {
		const loadErrorMessage =
			loadError.kind === "empty"
				? t("plugin.map-view.error.no_gps_samples")
				: t("plugin.map-view.error.telemetry_load_failed", {
						error: loadError.error,
					});
		return (
			<div
				className="text-muted-foreground bg-muted/40 flex h-full w-full items-center justify-center rounded-sm border px-3 text-center text-xs"
				data-testid="map-view-error"
			>
				{loadErrorMessage}
			</div>
		);
	}

	if (!fullTrack) {
		return (
			<div
				className="text-muted-foreground bg-muted/40 flex h-full w-full items-center justify-center text-xs"
				data-testid="map-view-loading-track"
			>
				{t("plugin.map-view.loading_track")}
			</div>
		);
	}

	if (basemapUnavailable) {
		const unavailableReason =
			basemapUnavailable.kind === "init_failed"
				? t("plugin.map-view.error.map_init_failed", {
						error: basemapUnavailable.error,
					})
				: basemapUnavailable.kind === "unreachable"
					? t("plugin.map-view.error.basemap_unreachable", {
							error: basemapUnavailable.error,
						})
					: t("plugin.map-view.error.basemap_timeout");
		return (
			<CanvasFallback track={fullTrack} ctx={ctx} reason={unavailableReason} />
		);
	}

	return (
		<div className="flex h-full w-full flex-col">
			<div
				ref={containerRef}
				className="min-h-0 flex-1"
				data-testid="map-view-canvas"
			/>
			{status && (
				<div className="text-muted-foreground flex items-center gap-3 border-t px-2 py-1 text-[10px] tabular-nums">
					<span>📍 {status.latlon}</span>
					<span>⛰ {status.alt}</span>
					{status.speed && <span>💨 {status.speed}</span>}
					{panoramic && showHeading && (
						<span data-testid="map-view-heading-reference">
							{outputView?.headingRad == null
								? t("plugin.map-view.heading.status_unavailable")
								: northCalibration.confident
									? t("plugin.map-view.heading.status_north_inferred")
									: t("plugin.map-view.heading.status_relative")}
						</span>
					)}
				</div>
			)}
		</div>
	);
}
