import type { AgentTool } from "rimeagent";
import {
	loadGpsTrack,
	loadTelemetryMeta,
	type GpsPoint,
	type GpsTimeBase,
	type TelemetryMeta,
} from "@rimecut/media-telemetry";
import type { MediaAsset } from "@/lib/media/types";
import { getPropertySourceTime } from "@/lib/plugins/property-source-time";
import type { TimelineElement, VideoElement } from "@/lib/timeline/types";
import { READ_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";
import { resolveMediaAsset } from "./resolve-media";

const TICKS_PER_SECOND = 120_000;
const STATIONARY_THRESHOLD_DEG = 1e-6;
const ALLOWED_KEYS = new Set([
	"elementId",
	"mediaId",
	"timelineTime",
	"localTime",
	"maxWaypoints",
]);

interface AssetGpsSummary {
	hasGps?: boolean;
	sampleCount?: number;
	sampleRate?: number;
	bbox?: {
		minLat: number;
		maxLat: number;
		minLon: number;
		maxLon: number;
	};
	durationSec?: number;
	cameraModel?: string;
	gpsTimeBase?: GpsTimeBase;
}

interface NormalizedFix {
	sourceTimeSec: number;
	lat: number;
	lon: number;
	alt?: number;
	speedMps?: number;
	dop?: number;
	isAcquired: boolean;
}

export interface SerializedGnssFix {
	sourceTimeSec: number;
	latitude: number;
	longitude: number;
	altitudeMeters?: number;
	speedMps?: number;
}

function roundFinite(
	value: number | undefined,
	digits: number,
): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Number(value.toFixed(digits));
}

function serializeFix(fix: NormalizedFix): SerializedGnssFix {
	const alt = roundFinite(fix.alt, 2);
	const speed = roundFinite(fix.speedMps, 2);
	return {
		sourceTimeSec: Number(fix.sourceTimeSec.toFixed(3)),
		latitude: Number(fix.lat.toFixed(6)),
		longitude: Number(fix.lon.toFixed(6)),
		...(alt !== undefined ? { altitudeMeters: alt } : {}),
		...(speed !== undefined ? { speedMps: speed } : {}),
	};
}

function haversineMeters(
	lat1: number,
	lon1: number,
	lat2: number,
	lon2: number,
): number {
	const toRad = Math.PI / 180;
	const dLat = (lat2 - lat1) * toRad;
	const dLon = (lon2 - lon1) * toRad;
	const a =
		Math.sin(dLat / 2) ** 2 +
		Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
	return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalizeGpsTrack(
	raw: readonly GpsPoint[],
	timeBase?: GpsTimeBase,
): NormalizedFix[] {
	const candidates = raw.filter(
		(p) =>
			p &&
			Number.isFinite(p.lat) &&
			Number.isFinite(p.lon) &&
			Number.isFinite(p.timestamp_us),
	);
	if (candidates.length === 0) return [];
	candidates.sort((a, b) => a.timestamp_us - b.timestamp_us);

	const accepted: GpsPoint[] = [];
	let lastTs = Number.NEGATIVE_INFINITY;
	for (const p of candidates) {
		if (p.timestamp_us === lastTs) continue;
		lastTs = p.timestamp_us;
		accepted.push(p);
	}
	if (accepted.length === 0) return [];

	const originUs = timeBase === "source-video" ? 0 : accepted[0].timestamp_us;
	return accepted.map((p) => ({
		sourceTimeSec: (p.timestamp_us - originUs) / 1_000_000,
		lat: p.lat,
		lon: p.lon,
		alt: Number.isFinite(p.alt) ? p.alt : undefined,
		speedMps:
			typeof p.speed === "number" && Number.isFinite(p.speed)
				? p.speed
				: undefined,
		dop:
			typeof p.dop === "number" && Number.isFinite(p.dop) ? p.dop : undefined,
		isAcquired: p.isAcquired !== false && !(p.lat === 0 && p.lon === 0),
	}));
}

function sampleTrackAtSourceSec(
	fixes: readonly NormalizedFix[],
	sourceTimeSec: number,
	timeBase?: GpsTimeBase,
): NormalizedFix | null {
	if (fixes.length === 0) return null;
	if (timeBase === "source-video" && sourceTimeSec < fixes[0].sourceTimeSec) {
		return null;
	}
	if (fixes[0].sourceTimeSec > 0 && sourceTimeSec < fixes[0].sourceTimeSec) {
		return null;
	}

	let lo = 0;
	let hi = fixes.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (fixes[mid].sourceTimeSec > sourceTimeSec) hi = mid;
		else lo = mid + 1;
	}
	const beforeIndex = Math.max(0, lo - 1);
	let acquiredIndex = beforeIndex;
	while (acquiredIndex >= 0 && !fixes[acquiredIndex].isAcquired) {
		acquiredIndex--;
	}
	const before = fixes[acquiredIndex];
	if (!before) return null;
	const after = fixes[lo];
	if (
		acquiredIndex !== beforeIndex ||
		!after?.isAcquired ||
		sourceTimeSec <= before.sourceTimeSec
	) {
		return before;
	}
	const span = after.sourceTimeSec - before.sourceTimeSec;
	const u = span > 0 ? (sourceTimeSec - before.sourceTimeSec) / span : 0;
	return {
		sourceTimeSec,
		lat: before.lat + (after.lat - before.lat) * u,
		lon: before.lon + (after.lon - before.lon) * u,
		alt:
			before.alt !== undefined && after.alt !== undefined
				? before.alt + (after.alt - before.alt) * u
				: (before.alt ?? after.alt),
		speedMps:
			before.speedMps !== undefined && after.speedMps !== undefined
				? before.speedMps + (after.speedMps - before.speedMps) * u
				: (before.speedMps ?? after.speedMps),
		dop:
			before.dop !== undefined && after.dop !== undefined
				? Math.max(before.dop, after.dop)
				: (before.dop ?? after.dop),
		isAcquired: true,
	};
}

function collectTimelineVideoElements(ctx: ToolContext): VideoElement[] {
	const scene = ctx.editor().scenes.getActiveSceneOrNull();
	if (!scene) return [];
	const videos: VideoElement[] = [];
	const pushFrom = (elements: readonly TimelineElement[]) => {
		for (const el of elements) {
			if (el.type === "video") videos.push(el);
		}
	};
	pushFrom(scene.tracks.main.elements);
	for (const track of scene.tracks.overlay) {
		pushFrom(track.elements);
	}
	return videos;
}

function validateGnssArgs(rawArgs: unknown): {
	elementId?: string;
	mediaId?: string;
	timelineTime?: number;
	localTime?: number;
	maxWaypoints: number;
} {
	if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
		throw new Error("arguments must be an object.");
	}
	const args = rawArgs as Record<string, unknown>;
	for (const key of Object.keys(args)) {
		if (!ALLOWED_KEYS.has(key)) {
			throw new Error(`Unknown arguments.${key}.`);
		}
	}
	if (args.timelineTime !== undefined && args.localTime !== undefined) {
		throw new Error("Supply at most one of timelineTime or localTime.");
	}

	let elementId: string | undefined;
	if (args.elementId !== undefined) {
		if (typeof args.elementId !== "string" || !args.elementId.trim()) {
			throw new Error("arguments.elementId must be a nonempty string.");
		}
		elementId = args.elementId.trim();
	}

	let mediaId: string | undefined;
	if (args.mediaId !== undefined) {
		if (typeof args.mediaId !== "string" || !args.mediaId.trim()) {
			throw new Error("arguments.mediaId must be a nonempty string.");
		}
		mediaId = args.mediaId.trim();
	}

	let timelineTime: number | undefined;
	if (args.timelineTime !== undefined) {
		if (
			typeof args.timelineTime !== "number" ||
			!Number.isFinite(args.timelineTime) ||
			args.timelineTime < 0
		) {
			throw new Error("arguments.timelineTime must be a non-negative number.");
		}
		timelineTime = args.timelineTime;
	}

	let localTime: number | undefined;
	if (args.localTime !== undefined) {
		if (
			typeof args.localTime !== "number" ||
			!Number.isFinite(args.localTime) ||
			args.localTime < 0
		) {
			throw new Error("arguments.localTime must be a non-negative number.");
		}
		localTime = args.localTime;
	}

	let maxWaypoints = 5;
	if (args.maxWaypoints !== undefined) {
		if (
			typeof args.maxWaypoints !== "number" ||
			!Number.isFinite(args.maxWaypoints) ||
			args.maxWaypoints < 2 ||
			args.maxWaypoints > 20
		) {
			throw new Error("arguments.maxWaypoints must be between 2 and 20.");
		}
		maxWaypoints = Math.round(args.maxWaypoints);
	}

	return {
		...(elementId !== undefined ? { elementId } : {}),
		...(mediaId !== undefined ? { mediaId } : {}),
		...(timelineTime !== undefined ? { timelineTime } : {}),
		...(localTime !== undefined ? { localTime } : {}),
		maxWaypoints,
	};
}

export interface MediaGnssTelemetryLoader {
	loadGpsTrack?: (assetId: string) => Promise<GpsPoint[] | undefined>;
	loadTelemetryMeta?: (assetId: string) => Promise<TelemetryMeta | undefined>;
}

export function createGetMediaGnssTool(
	ctx: ToolContext,
	loader: MediaGnssTelemetryLoader = {},
): AgentTool {
	const readGpsTrack = loader.loadGpsTrack ?? loadGpsTrack;
	const readTelemetryMeta = loader.loadTelemetryMeta ?? loadTelemetryMeta;
	return {
		name: "get_media_gnss",
		annotations: READ_ANNOTATIONS,
		description:
			"Read GNSS/GPS telemetry coordinates (latitude, longitude, altitude, speed, bounding box, and sampled waypoints) " +
			"from a timeline video clip (elementId) or project media asset (mediaId). " +
			"Maps timelineTime/localTime/playhead accurately through clip trim and speed retime. " +
			"Omit elementId and mediaId to auto-inspect the selected clip or discover all GNSS-enabled clips in the project. " +
			"Pair the returned latitude and longitude with web_search to look up place names, landmarks, addresses, or geographic context.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description:
						"Timeline video element ID, 8-char prefix, name, or index. Accounts for clip trimStart/trimEnd and speed retime.",
				},
				mediaId: {
					type: "string",
					description:
						"Project media asset ID or unique prefix (from list_media).",
				},
				timelineTime: {
					type: "number",
					minimum: 0,
					description:
						"Optional timeline timestamp in seconds to sample the exact GNSS coordinate.",
				},
				localTime: {
					type: "number",
					minimum: 0,
					description:
						"Optional clip-local timestamp (or source-media timestamp when only mediaId is given) in seconds.",
				},
				maxWaypoints: {
					type: "number",
					minimum: 2,
					maximum: 20,
					description:
						"Maximum number of evenly spaced waypoints to return along the track (2-20, default 5).",
				},
			},
			required: [],
			additionalProperties: false,
		},
		async execute(rawArgs) {
			try {
				const parsed = validateGnssArgs(rawArgs);
				const editor = ctx.editor();
				const assets = editor.media?.getAssets?.() ?? [];

				let targetElement: VideoElement | undefined;
				let targetAsset: MediaAsset | undefined;

				if (parsed.elementId !== undefined) {
					const resolved = ctx.resolve.element(parsed.elementId);
					if (!resolved) {
						return {
							success: false,
							message:
								"Timeline element not found or ambiguous; call get_timeline first.",
						};
					}
					if (resolved.element.type !== "video") {
						return {
							success: false,
							message: `Element "${resolved.element.name}" is of type "${resolved.element.type}"; only video elements carry GNSS telemetry.`,
						};
					}
					targetElement = resolved.element;
					targetAsset = assets.find((a) => a.id === targetElement?.mediaId);
					if (!targetAsset) {
						return {
							success: false,
							message: `Media asset "${targetElement.mediaId}" for element "${targetElement.name}" is unavailable or offline.`,
						};
					}
				} else if (parsed.mediaId !== undefined) {
					const asset = resolveMediaAsset(assets, parsed.mediaId);
					if (!asset) {
						return {
							success: false,
							message:
								"Media asset not found or ambiguous; call list_media first.",
						};
					}
					targetAsset = asset;
				} else {
					// Auto-discovery when neither elementId nor mediaId is provided.
					const selected = editor.selection?.getSelectedElements?.() ?? [];
					if (selected.length === 1) {
						const resolved = ctx.resolve.element(selected[0].elementId);
						const selectedEl = resolved?.element;
						if (selectedEl?.type === "video") {
							const candidateAsset = assets.find(
								(a) => a.id === selectedEl.mediaId,
							);
							if (candidateAsset) {
								targetElement = selectedEl;
								targetAsset = candidateAsset;
							}
						}
					}

					if (!targetAsset) {
						const videoAssets = assets.filter((a) => a.type === "video");
						const timelineVideos = collectTimelineVideoElements(ctx);
						const gnssAssets: Array<{
							asset: MediaAsset;
							hasSummary: boolean;
							rawTrack?: GpsPoint[];
						}> = [];

						for (const asset of videoAssets) {
							const summary = asset.gps as AssetGpsSummary | undefined;
							if (summary?.hasGps) {
								gnssAssets.push({ asset, hasSummary: true });
								continue;
							}
							const track = await readGpsTrack(asset.id).catch(() => undefined);
							if (track && track.length > 0) {
								gnssAssets.push({
									asset,
									hasSummary: false,
									rawTrack: track,
								});
							}
						}

						if (gnssAssets.length === 0) {
							return {
								success: true,
								message:
									"No GNSS/GPS telemetry found on any media asset in the current project.",
								data: {
									hasGnss: false,
									assets: [],
								},
							};
						}

						if (gnssAssets.length === 1) {
							targetAsset = gnssAssets[0].asset;
							const matchingClips = timelineVideos.filter(
								(el) => el.mediaId === targetAsset?.id,
							);
							if (matchingClips.length === 1) {
								targetElement = matchingClips[0];
							}
						} else {
							const items = gnssAssets.map(({ asset, rawTrack }) => {
								const summary = asset.gps as AssetGpsSummary | undefined;
								const clipIds = timelineVideos
									.filter((el) => el.mediaId === asset.id)
									.map((el) => el.id);
								const bbox = summary?.bbox;
								return {
									mediaId: asset.id,
									name: asset.name,
									sampleCount: summary?.sampleCount ?? rawTrack?.length ?? 0,
									...(summary?.cameraModel
										? { cameraModel: summary.cameraModel }
										: {}),
									...(bbox
										? {
												bbox: {
													minLat: Number(bbox.minLat.toFixed(6)),
													maxLat: Number(bbox.maxLat.toFixed(6)),
													minLon: Number(bbox.minLon.toFixed(6)),
													maxLon: Number(bbox.maxLon.toFixed(6)),
												},
											}
										: {}),
									timelineElementIds: clipIds,
								};
							});
							const lines = [
								`Found ${items.length} GNSS-enabled media assets. Call get_media_gnss with elementId or mediaId to inspect detailed coordinates:`,
								...items.map(
									(item, idx) =>
										`${idx + 1}. "${item.name}" (mediaId: ${item.mediaId}${item.timelineElementIds.length > 0 ? `, clips: ${item.timelineElementIds.map((id) => id.slice(0, 8)).join(", ")}` : ""}) — ${item.sampleCount} samples${item.bbox ? `, bbox [${item.bbox.minLat}, ${item.bbox.minLon}]..[${item.bbox.maxLat}, ${item.bbox.maxLon}]` : ""}`,
								),
							];
							return {
								success: true,
								message: lines.join("\n"),
								data: {
									hasGnss: true,
									assets: items,
								},
							};
						}
					}
				}

				const summary = targetAsset.gps as AssetGpsSummary | undefined;
				const [rawTrack, meta] = await Promise.all([
					readGpsTrack(targetAsset.id).catch(() => undefined),
					readTelemetryMeta(targetAsset.id).catch(() => undefined),
				]);

				const timeBase = meta?.gpsTimeBase ?? summary?.gpsTimeBase;
				const fixes = rawTrack ? normalizeGpsTrack(rawTrack, timeBase) : [];
				const acquiredFixes = fixes.filter((f) => f.isAcquired);

				// Fallback when only persisted MediaAsset.gps summary exists without IndexedDB samples.
				if (acquiredFixes.length === 0) {
					if (summary?.hasGps && summary.bbox) {
						const centerLat = Number(
							((summary.bbox.minLat + summary.bbox.maxLat) / 2).toFixed(6),
						);
						const centerLon = Number(
							((summary.bbox.minLon + summary.bbox.maxLon) / 2).toFixed(6),
						);
						const bbox = {
							minLat: Number(summary.bbox.minLat.toFixed(6)),
							maxLat: Number(summary.bbox.maxLat.toFixed(6)),
							minLon: Number(summary.bbox.minLon.toFixed(6)),
							maxLon: Number(summary.bbox.maxLon.toFixed(6)),
						};
						return {
							success: true,
							message:
								`GNSS summary for "${targetAsset.name}" (mediaId: ${targetAsset.id}): ` +
								`center (${centerLat}, ${centerLon}), bbox [${bbox.minLat}, ${bbox.minLon}]..[${bbox.maxLat}, ${bbox.maxLon}]. ` +
								`Call web_search with latitude=${centerLat}, longitude=${centerLon} to look up geographic information.`,
							data: {
								hasGnss: true,
								trackLoaded: false,
								mediaId: targetAsset.id,
								mediaName: targetAsset.name,
								...(targetElement ? { elementId: targetElement.id } : {}),
								sampleCount: summary.sampleCount ?? 0,
								...(summary.cameraModel
									? { cameraModel: summary.cameraModel }
									: {}),
								bbox,
								representativeFix: {
									latitude: centerLat,
									longitude: centerLon,
								},
							},
						};
					}

					return {
						success: true,
						message: `Media "${targetAsset.name}" (${targetAsset.id}) does not contain valid GNSS/GPS coordinates.`,
						data: {
							hasGnss: false,
							mediaId: targetAsset.id,
							mediaName: targetAsset.name,
							...(targetElement ? { elementId: targetElement.id } : {}),
						},
					};
				}

				// Determine active source-time window (respecting clip trim and retime when element is targeted).
				let windowStartSec = acquiredFixes[0].sourceTimeSec;
				let windowEndSec =
					acquiredFixes[acquiredFixes.length - 1].sourceTimeSec;
				if (targetElement) {
					const t0 =
						getPropertySourceTime(targetElement, targetElement.startTime) /
						TICKS_PER_SECOND;
					const t1 =
						getPropertySourceTime(
							targetElement,
							targetElement.startTime + targetElement.duration,
						) / TICKS_PER_SECOND;
					windowStartSec = Math.min(t0, t1);
					windowEndSec = Math.max(t0, t1);
				}

				const windowFixes = acquiredFixes.filter(
					(f) =>
						f.sourceTimeSec >= windowStartSec - 1e-3 &&
						f.sourceTimeSec <= windowEndSec + 1e-3,
				);
				const activeFixes =
					windowFixes.length > 0 ? windowFixes : acquiredFixes;

				let minLat = Number.POSITIVE_INFINITY;
				let maxLat = Number.NEGATIVE_INFINITY;
				let minLon = Number.POSITIVE_INFINITY;
				let maxLon = Number.NEGATIVE_INFINITY;
				let minAlt = Number.POSITIVE_INFINITY;
				let maxAlt = Number.NEGATIVE_INFINITY;
				let maxSpeed = Number.NEGATIVE_INFINITY;
				let totalDistanceMeters = 0;

				for (let i = 0; i < activeFixes.length; i++) {
					const f = activeFixes[i];
					if (f.lat < minLat) minLat = f.lat;
					if (f.lat > maxLat) maxLat = f.lat;
					if (f.lon < minLon) minLon = f.lon;
					if (f.lon > maxLon) maxLon = f.lon;
					if (f.alt !== undefined) {
						if (f.alt < minAlt) minAlt = f.alt;
						if (f.alt > maxAlt) maxAlt = f.alt;
					}
					if (f.speedMps !== undefined && f.speedMps > maxSpeed) {
						maxSpeed = f.speedMps;
					}
					if (i > 0) {
						const prev = activeFixes[i - 1];
						totalDistanceMeters += haversineMeters(
							prev.lat,
							prev.lon,
							f.lat,
							f.lon,
						);
					}
				}

				const isStationary =
					maxLat - minLat < STATIONARY_THRESHOLD_DEG &&
					maxLon - minLon < STATIONARY_THRESHOLD_DEG;

				// Compute sampled fix at requested timelineTime / localTime / playhead.
				let querySourceSec: number;
				let queryLabel: string;
				if (parsed.timelineTime !== undefined) {
					if (targetElement) {
						const timelineTicks = ctx.convert.toTicks(parsed.timelineTime);
						querySourceSec =
							getPropertySourceTime(targetElement, timelineTicks) /
							TICKS_PER_SECOND;
					} else {
						querySourceSec = parsed.timelineTime;
					}
					queryLabel = `timelineTime=${parsed.timelineTime.toFixed(2)}s`;
				} else if (parsed.localTime !== undefined) {
					if (targetElement) {
						const timelineTicks =
							targetElement.startTime + ctx.convert.toTicks(parsed.localTime);
						querySourceSec =
							getPropertySourceTime(targetElement, timelineTicks) /
							TICKS_PER_SECOND;
					} else {
						querySourceSec = parsed.localTime;
					}
					queryLabel = `localTime=${parsed.localTime.toFixed(2)}s`;
				} else if (targetElement) {
					const playheadTicks = editor.playback?.getCurrentTime?.() ?? 0;
					if (
						playheadTicks >= targetElement.startTime &&
						playheadTicks <= targetElement.startTime + targetElement.duration
					) {
						querySourceSec =
							getPropertySourceTime(targetElement, playheadTicks) /
							TICKS_PER_SECOND;
						queryLabel = `playhead=${(playheadTicks / TICKS_PER_SECOND).toFixed(2)}s`;
					} else {
						querySourceSec = (windowStartSec + windowEndSec) / 2;
						queryLabel = `clipMidpoint (source=${querySourceSec.toFixed(2)}s)`;
					}
				} else {
					querySourceSec = activeFixes[0].sourceTimeSec;
					queryLabel = `start (source=${querySourceSec.toFixed(2)}s)`;
				}

				const sampledRaw =
					sampleTrackAtSourceSec(fixes, querySourceSec, timeBase) ??
					activeFixes[0];
				const sampledFix = serializeFix(sampledRaw);
				const startFix = serializeFix(activeFixes[0]);
				const endFix = serializeFix(activeFixes[activeFixes.length - 1]);

				// Downsample evenly spaced waypoints.
				const waypointCount = Math.min(parsed.maxWaypoints, activeFixes.length);
				const waypoints: SerializedGnssFix[] = [];
				if (waypointCount === 1) {
					waypoints.push(startFix);
				} else {
					for (let i = 0; i < waypointCount; i++) {
						const idx = Math.round(
							(i * (activeFixes.length - 1)) / (waypointCount - 1),
						);
						waypoints.push(serializeFix(activeFixes[idx]));
					}
				}

				const bbox = {
					minLat: Number(minLat.toFixed(6)),
					maxLat: Number(maxLat.toFixed(6)),
					minLon: Number(minLon.toFixed(6)),
					maxLon: Number(maxLon.toFixed(6)),
				};
				const cameraLabel = [
					meta?.cameraBrand,
					meta?.cameraModel ?? summary?.cameraModel,
				]
					.filter(
						(v): v is string => typeof v === "string" && v.trim().length > 0,
					)
					.join(" ");
				const hasAltRange = Number.isFinite(minAlt) && Number.isFinite(maxAlt);
				const roundedDist = Math.round(totalDistanceMeters);
				const roundedMaxSpeed = roundFinite(
					Number.isFinite(maxSpeed) ? maxSpeed : undefined,
					2,
				);

				const lines: string[] = [
					`GNSS telemetry for "${targetAsset.name}" (mediaId: ${targetAsset.id}${targetElement ? `, elementId: ${targetElement.id}` : ""}):`,
					`- Sampled (${queryLabel}): lat=${sampledFix.latitude}, lon=${sampledFix.longitude}${sampledFix.altitudeMeters !== undefined ? `, alt=${sampledFix.altitudeMeters}m` : ""}${sampledFix.speedMps !== undefined ? `, speed=${sampledFix.speedMps}m/s` : ""}`,
					`- Start -> End: (${startFix.latitude}, ${startFix.longitude}) -> (${endFix.latitude}, ${endFix.longitude})`,
					`- Motion: ${isStationary ? "stationary" : `${roundedDist}m path distance`}${roundedMaxSpeed !== undefined ? `, max speed ${roundedMaxSpeed}m/s` : ""}${hasAltRange ? `, altitude ${Number(minAlt.toFixed(1))}m..${Number(maxAlt.toFixed(1))}m` : ""} (${activeFixes.length} fixes${cameraLabel ? `, ${cameraLabel}` : ""})`,
					`Tip: Call web_search with latitude=${sampledFix.latitude}, longitude=${sampledFix.longitude} to look up reverse-geocoded place names, landmarks, or regional info.`,
				];

				return {
					success: true,
					message: lines.join("\n"),
					data: {
						hasGnss: true,
						trackLoaded: true,
						mediaId: targetAsset.id,
						mediaName: targetAsset.name,
						...(targetElement ? { elementId: targetElement.id } : {}),
						...(cameraLabel ? { camera: cameraLabel } : {}),
						...(timeBase ? { timeBase } : {}),
						sampleCount: fixes.length,
						acquiredCount: activeFixes.length,
						isStationary,
						totalDistanceMeters: roundedDist,
						...(roundedMaxSpeed !== undefined
							? { maxSpeedMps: roundedMaxSpeed }
							: {}),
						...(hasAltRange
							? {
									altitudeRangeMeters: {
										min: Number(minAlt.toFixed(2)),
										max: Number(maxAlt.toFixed(2)),
									},
								}
							: {}),
						bbox,
						sampledAt: {
							query: queryLabel,
							...sampledFix,
						},
						startFix,
						endFix,
						waypoints,
					},
				};
			} catch (error) {
				return {
					success: false,
					message:
						error instanceof Error
							? error.message
							: "Failed to read media GNSS telemetry.",
				};
			}
		},
	};
}
