import type { GaugeChannel } from "@rimecut/media-telemetry";
import {
	applyDrivers,
	resolveDriverInputs,
	type PartState,
	type UnitSystem,
} from "@/lib/gauge/driver-engine";
import { renderGaugeSprite } from "@/lib/gauge/sprite-renderer";
import { getGaugeDefinition } from "@/lib/gauge/gauge-catalog";
import { loadGaugeNumericFont } from "@/lib/gauge/gauge-font";
import type { GaugeMovementContext } from "@/lib/gauge/channels-movement";
import {
	peekGaugeChannels,
	ensureGaugeChannels,
} from "@/lib/gauge/data-service";
import { getSourceTimeAtClipTime } from "@/lib/retime";
import type { RetimeConfig, VideoElement } from "@/lib/timeline";
import type { MediaAsset } from "@/lib/media/types";
import type { MotionGaugeDescriptor } from "../compositor/types";
import {
	VisualNode,
	type ResolvedVisualSourceNodeState,
	type VisualNodeParams,
} from "./visual-node";
import { createOffscreenCanvas } from "../canvas-utils";

/**
 * GaugeNode params (design §4.1): the element's gauge identity plus the
 * resolve-time snapshot — pre-sampled A channels, live-evaluated B
 * channels, and the pure-data movement context the channels close over.
 * Workers rebuild everything from these fields; nothing here is
 * structured-clone-hostile.
 */
export interface GaugeNodeParams extends VisualNodeParams {
	gaugeId: string;
	bindings: Record<string, string>;
	props?: Record<string, string | number | boolean>;
	unitSystem: "metric" | "imperial";
	/** Loaded channel snapshot (A pre-sampled + B closures). */
	channels: readonly GaugeChannel[];
	/** B-source movement context of the anchor video element. */
	movementContext: GaugeMovementContext;
	/** A-source anchor: source element timing for time mapping. */
	sourceTiming: {
		startTime: number;
		trimStart: number;
		duration?: number;
		retime?: RetimeConfig;
	} | null;
	/** Telemetry asset id (IndexedDB key) for A-source loading. */
	sourceMediaId?: string;
	/** Pure-data source clip and asset for real motion-attitude sampling. */
	motionAnchor?: VideoElement;
	motionAsset?: MediaAsset;
	motionPreviewOverride?: Partial<
		Record<"pan" | "tilt" | "roll" | "fov" | "distortion", number>
	>;
}

export interface ResolvedGaugeNodeState extends ResolvedVisualSourceNodeState {
	states: readonly PartState[];
	motion?: MotionGaugeDescriptor;
	motionSourcePtsUs?: number;
}

interface GaugeBitmapCacheEntry {
	canvas: OffscreenCanvas;
	key: string;
}

const gaugeBitmapCache = new Map<string, GaugeBitmapCacheEntry>();

export function releaseGaugeBitmapNamespace(namespace: string): void {
	for (const [key, entry] of gaugeBitmapCache) {
		if (!key.startsWith(namespace)) continue;
		entry.canvas.width = entry.canvas.height = 0;
		gaugeBitmapCache.delete(key);
	}
}

let gaugeFontEpoch = 0;
let gaugeFontKickoff = false;

/**
 * The embedded numeric font registers asynchronously (FontFace). Text
 * layers rasterize with the fallback stack until it is ready, so the
 * first bitmaps may show fallback glyphs. Kick the load on first
 * rasterization; when it settles, bump a cache-key epoch and drop the
 * bitmaps — the next resolve repaints with the real face and the new
 * contentKey (epoch-prefixed) forces the compositor to re-upload even
 * for value-static gauges.
 */
function ensureGaugeFontReady(): void {
	if (gaugeFontKickoff) return;
	gaugeFontKickoff = true;
	void loadGaugeNumericFont().then(() => {
		gaugeFontEpoch += 1;
		gaugeBitmapCache.clear();
	});
}
/**
 * Rasterize the gauge sprite with the given part states into a cached
 * canvas. Two-level cost control (design §4.3):
 * - unchanged states (serialized key) return immediately — scrubbing
 *   within a sample gap reuses the bitmap (TypeUnchanged semantics);
 * - changed states repaint INTO the retained canvas (clear + redraw)
 *   instead of allocating a fresh OffscreenCanvas per frame — seek
 *   sweeps allocated hundreds of 512×512 canvases per second and GC
 *   pressure stalled the preview pipeline.
 */
export function rasterizeGaugeBitmap({
	instanceKey,
	gaugeId,
	states,
}: {
	/** Per-element key: instances of the same widget must not share a canvas. */
	instanceKey: string;
	gaugeId: string;
	states: readonly PartState[];
}): { canvas: OffscreenCanvas | null; contentKey: string } | null {
	const definition = getGaugeDefinition({ gaugeId });
	if (!definition) {
		return null;
	}
	ensureGaugeFontReady();
	const cacheKey = `f${gaugeFontEpoch}:${JSON.stringify(states)}`;
	const cacheId = `${instanceKey}:${gaugeId}`;
	const cached = gaugeBitmapCache.get(cacheId);
	if (cached && cached.key === cacheKey) {
		return { canvas: cached.canvas, contentKey: cacheKey };
	}

	const { width, height } = definition.size;
	try {
		let canvas = cached?.canvas;
		if (!canvas) {
			canvas = createOffscreenCanvas({ width, height }) as OffscreenCanvas;
		}
		const ctx = canvas.getContext("2d") as
			| CanvasRenderingContext2D
			| OffscreenCanvasRenderingContext2D
			| null;
		if (!ctx) return null;
		ctx.clearRect(0, 0, width, height);
		renderGaugeSprite({ ctx, sprite: definition.sprite, states });
		const entry: GaugeBitmapCacheEntry = { canvas, key: cacheKey };
		gaugeBitmapCache.set(cacheId, entry);
		return { canvas, contentKey: cacheKey };
	} catch {
		// Bun and other headless hosts have neither OffscreenCanvas nor DOM.
		// A missing bitmap is intentionally a silent hidden gauge.
		return null;
	}
}
export function computeGaugeStates({
	gaugeId,
	values,
	previous,
	unitSystem = "metric",
}: {
	gaugeId: string;
	values: Record<string, number | undefined>;
	previous?: readonly PartState[];
	unitSystem?: UnitSystem;
}): readonly PartState[] {
	const definition = getGaugeDefinition({ gaugeId });
	if (!definition) {
		return [];
	}
	return applyDrivers({
		drivers: definition.drivers,
		values,
		previous,
		unitSystem,
	});
}

/**
 * Sample input-slot values at one instant. Time domains (design §4.2):
 * - `timelineTicks` is the ABSOLUTE timeline playhead; the A-source
 *   mapping consumes it (sourceTime = trimStart + (playhead −
 *   anchor.startTime) × retimeRate). Passing gauge-local time here was
 *   the constant-zero bug: the anchor's start was subtracted twice.
 * - `localTicks` is the gauge's own local time; B view-* channels
 *   evaluate on it because movement tracks are authored in element
 *   local time.
 */
export function sampleGaugeInputs({
	params,
	channels,
	timelineTicks,
	localTicks,
}: {
	params: GaugeNodeParams;
	/** Effective channel list (A merged over B); defaults to params.channels. */
	channels?: readonly GaugeChannel[];
	timelineTicks: number;
	localTicks: number;
}): Record<string, number | undefined> {
	const sourceTimeSec = resolveSourceTimeSec({
		timing: params.sourceTiming,
		timelineTicks,
	});
	return resolveDriverInputs({
		bindings: params.bindings,
		channels: channels ?? params.channels,
		sourceTimeSec,
		timelineTicks: localTicks,
	});
}

const TICKS_PER_SECOND = 120_000;

function resolveSourceTimeSec({
	timing,
	timelineTicks,
}: {
	timing: GaugeNodeParams["sourceTiming"];
	timelineTicks: number;
}): number | null {
	if (!timing) {
		return null;
	}
	const clipTimeTicks = timelineTicks - timing.startTime;
	const sourceTimeTicks =
		timing.trimStart +
		getSourceTimeAtClipTime({
			clipTime: clipTimeTicks,
			retime: timing.retime,
			sourceStart: timing.trimStart,
		});
	return sourceTimeTicks / TICKS_PER_SECOND;
}

export class GaugeNode extends VisualNode<
	GaugeNodeParams,
	ResolvedGaugeNodeState
> {
	previousStates: readonly PartState[] = [];

	private lastBitmapCanvas: OffscreenCanvas | null = null;

	/**
	 * Resolve-time A-source channel resolution. Preview rebuilds the
	 * render tree on every timeline edit, so this node instance is
	 * transient — load state must live in the data service's per-asset
	 * cache, never on the node. Synchronously merge the cached snapshot
	 * when present; otherwise kick a background load (deduplicated in
	 * the service) and let the next invalidate pick the snapshot up.
	 */
	private mergedChannelsCache: {
		base: readonly GaugeChannel[];
		snapshot: readonly GaugeChannel[];
		merged: readonly GaugeChannel[];
	} | null = null;

	/**
	 * Resolve-time A-source channel resolution. Preview rebuilds the
	 * render tree on every timeline edit, so this node instance is
	 * transient — load state must live in the data service's per-asset
	 * cache, never on the node. Synchronously merge the cached snapshot
	 * when present; otherwise kick a background load (deduplicated in
	 * the service) and let the next invalidate pick the snapshot up.
	 * The merge is memoized per (base channels, snapshot) pair — per-frame
	 * resolves were allocating a Map + array every frame.
	 */
	private channelsWithSourceA(): readonly GaugeChannel[] {
		const mediaId = this.params.sourceMediaId;
		if (!mediaId) {
			return this.params.channels;
		}
		const cached = peekGaugeChannels({ assetId: mediaId });
		if (cached === null) {
			void ensureGaugeChannels({ assetId: mediaId }).catch((error) => {
				// §6.6: telemetry failure must not break rendering.
				console.warn("gauge A-source channels unavailable", mediaId, error);
			});
			return this.params.channels;
		}
		const memo = this.mergedChannelsCache;
		if (
			memo &&
			memo.base === this.params.channels &&
			memo.snapshot === cached
		) {
			return memo.merged;
		}
		const byId = new Map(this.params.channels.map((c) => [c.id, c]));
		for (const channel of cached) {
			byId.set(channel.id, channel);
		}
		const merged = Array.from(byId.values());
		this.mergedChannelsCache = {
			base: this.params.channels,
			snapshot: cached,
			merged,
		};
		return merged;
	}

	getSource({
		timelineTicks,
		localTicks,
	}: {
		timelineTicks: number;
		localTicks: number;
	}): {
		canvas: OffscreenCanvas | null;
		states: readonly PartState[];
		/** Serialized-state fingerprint: identical to the bitmap cache key. */
		contentKey: string;
	} {
		const values = sampleGaugeInputs({
			params: this.params,
			channels: this.channelsWithSourceA(),
			timelineTicks,
			localTicks,
		});
		const states = computeGaugeStates({
			gaugeId: this.params.gaugeId,
			values,
			previous: this.previousStates,
			unitSystem: this.params.unitSystem,
		});
		this.previousStates = states;
		const rasterized = rasterizeGaugeBitmap({
			instanceKey: this.params.elementId ?? this.params.gaugeId,
			gaugeId: this.params.gaugeId,
			states,
		});
		const canvas = rasterized?.canvas ?? null;
		const contentKey =
			rasterized?.contentKey ??
			// Headless hosts (no canvas): unique key keeps the hidden-frame
			// semantics explicit instead of pretending content repeated.
			`nocanvas:${timelineTicks}:${localTicks}`;
		if (canvas) {
			this.lastBitmapCanvas = canvas;
		}
		return { canvas: this.lastBitmapCanvas, states, contentKey };
	}
}
