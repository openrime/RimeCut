import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { graphicsRegistry, registerDefaultGraphics } from "@/lib/graphics";
import { DEFAULT_NEW_ELEMENT_DURATION } from "@/lib/timeline/creation";
import type { CreateTimelineElement, TrackType } from "@/lib/timeline";
import type { MediaAsset } from "@/lib/media/types";
import type {
	TimelineEditCommand,
	TimelineElementSpec,
	TimelineInsertDefaults,
	TimelineInsertMediaMetadata,
} from "@rimecut/api/headless";
import { generateUUID } from "@/utils/id";

export interface InsertElementParams {
	element: CreateTimelineElement;
	placement:
		| { mode: "explicit"; trackId: string }
		| { mode: "auto"; trackType?: TrackType; insertIndex?: number };
}

/** Materialize host metadata/plugin contributions; placement and project policy stay in Rust. */
export function buildInsertIntent(
	{ element, placement }: InsertElementParams,
	assets: readonly MediaAsset[],
	sceneId: string,
	expectedRevision: number,
): Extract<TimelineEditCommand, { kind: "timeline.insert" }> {
	if (element.type === "graphic") {
		registerDefaultGraphics();
		if (!graphicsRegistry.has(element.definitionId))
			throw new Error("Graphic definition is unavailable");
	}
	const mediaId = "mediaId" in element ? element.mediaId : undefined;
	const asset = mediaId
		? assets.find((asset) => asset.id === mediaId)
		: undefined;
	const contribution = Object.assign(
		{},
		...injectionDispatcher.dispatch("media.insertClip", {
			mediaId: mediaId ?? "",
			metadata: (asset ?? {}) as Record<string, unknown>,
			elementType: element.type,
		}),
	) as {
		params?: Record<string, unknown>;
		canvasSize?: { width: number; height: number };
	};
	const data = portableInsertValue({
		...element,
		id: generateUUID(),
		trimStart: element.trimStart ?? 0,
		trimEnd: element.trimEnd ?? 0,
		duration: element.duration ?? DEFAULT_NEW_ELEMENT_DURATION,
	}) as Record<string, unknown>;
	const projection: TimelineElementSpec = {
		id: String(data.id),
		type: String(data.type),
		startTime: Number(data.startTime),
		duration: Number(data.duration),
		trimStart: Number(data.trimStart),
		trimEnd: Number(data.trimEnd),
		params: data.params as TimelineElementSpec["params"],
		...(typeof data.name === "string" && data.name ? { name: data.name } : {}),
		...(typeof data.mediaId === "string" ? { mediaId: data.mediaId } : {}),
		...(typeof data.sourceUrl === "string"
			? { sourceUrl: data.sourceUrl }
			: {}),
		...(typeof data.sourceDuration === "number"
			? { sourceDuration: data.sourceDuration }
			: {}),
	};
	const defaults: TimelineInsertDefaults = {
		...(contribution.params
			? {
					params: Object.fromEntries(
						Object.entries(contribution.params).filter(
							(entry): entry is [string, string | number | boolean] =>
								typeof entry[1] === "string" ||
								typeof entry[1] === "boolean" ||
								(typeof entry[1] === "number" && Number.isFinite(entry[1])),
						),
					),
				}
			: {}),
		...(contribution.canvasSize ? { canvasSize: contribution.canvasSize } : {}),
	};
	const metadata: TimelineInsertMediaMetadata = {
		...(asset?.width ? { width: asset.width } : {}),
		...(asset?.height ? { height: asset.height } : {}),
		...(asset?.type === "video" && asset.fps ? { fps: asset.fps } : {}),
	};
	return {
		kind: "timeline.insert",
		commandId: `ui-insert-${generateUUID()}`,
		expectedRevision,
		sceneId,
		payload: {
			payloadVersion: 1,
			element: projection,
			elementData: data,
			placement:
				placement.mode === "explicit"
					? { mode: "explicit", trackId: placement.trackId }
					: {
							mode: "auto",
							newTrackId: generateUUID(),
							...(placement.trackType
								? { trackType: placement.trackType }
								: {}),
							...(placement.insertIndex !== undefined
								? { insertIndex: placement.insertIndex }
								: {}),
						},
			...(Object.keys(metadata).length ? { mediaMetadata: metadata } : {}),
			...(Object.keys(defaults).length ? { insertionDefaults: defaults } : {}),
		},
	};
}

function portableInsertValue(value: unknown, path = "element"): unknown {
	if (value === undefined) return undefined;
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean"
	) {
		if (typeof value === "string" && /^data:(image|video)\//i.test(value)) {
			if (path.endsWith(".thumbnail")) return "";
			throw new Error(
				`Pixel payload cannot be inserted through Session: ${path}`,
			);
		}
		return value;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`Non-finite value at ${path}`);
		return value;
	}
	if (value instanceof Date) return value.toISOString();
	if (Array.isArray(value))
		return value.map((child, index) => {
			if (child === undefined)
				throw new Error(`Undefined array entry at ${path}`);
			return portableInsertValue(child, `${path}[${index}]`);
		});
	if (
		typeof value !== "object" ||
		Object.getPrototypeOf(value) !== Object.prototype
	)
		throw new Error(`Nonportable insertion data at ${path}`);
	return Object.fromEntries(
		Object.entries(value).flatMap(([key, child]) => {
			if (key === "buffer" && path === "element") return [];
			if (/^(pixels|bitmap|rawPixels|pixelData|rgba|rgba8|bytes)$/i.test(key))
				throw new Error(`Pixel field cannot be inserted: ${path}.${key}`);
			if (child === undefined) return [];
			return [[key, portableInsertValue(child, `${path}.${key}`)]];
		}),
	);
}
