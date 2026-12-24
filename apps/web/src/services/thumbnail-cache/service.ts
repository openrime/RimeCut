"use client";

import type { AssetThumbnailPlan } from "@rimecut/api";
import { pickPanoramaThumbnailFrameCount } from "@rimecut/panorama-contract";
import { renderThumbnailDataUrl } from "@/lib/media/thumbnail";
import type { MediaAsset } from "@/lib/media/types";
import type { ThumbnailStrip } from "./types";
import { THUMBNAIL_ATLAS_PIXEL_BYTES } from "./pixel-budget";
import {
	boundThumbnailPlan,
	canSeedStitchedCover,
	MAX_STRIP_ATLAS_DIMENSION_PX,
	sameThumbnailPlan,
} from "./worker-protocol";
import {
	getThumbnailWorkerGeneration,
	streamAssetThumbnails,
	subscribeThumbnailWorkerLifecycle,
} from "./worker-client";

export const DEFAULT_STRIP_FRAME_HEIGHT_PX = 96;
const MAX_FRAMES = 96;
const MAX_ATLAS_BYTES =
	MAX_STRIP_ATLAS_DIMENSION_PX * DEFAULT_STRIP_FRAME_HEIGHT_PX * 4;

export function pickFrameCount({
	durationSec,
}: {
	durationSec: number | undefined;
}): number {
	if (
		durationSec === undefined ||
		!Number.isFinite(durationSec) ||
		durationSec <= 0
	)
		return 4;
	return Math.min(MAX_FRAMES, Math.max(4, Math.ceil(durationSec)));
}

function savedStitchedCoverUrl(
	asset: MediaAsset,
	showWhileTelemetryPending = false,
): string | undefined {
	if (asset.thumbnailTelemetryFingerprint !== asset.telemetryFingerprint)
		return undefined;
	if (
		asset.telemetryStatus === "pending" &&
		(!showWhileTelemetryPending || !asset.telemetryFingerprint)
	)
		return undefined;
	return asset.thumbnailUrl;
}

export function stitchedFilmstripCover(asset: MediaAsset | null | undefined) {
	if (!asset?.panoramic?.needsStitching) return undefined;
	const url = savedStitchedCoverUrl(asset, true);
	const { duration } = asset;
	if (!url || !Number.isFinite(duration) || duration <= 0) return undefined;
	const plan = boundThumbnailPlan(
		{
			frameCount: pickPanoramaThumbnailFrameCount(
				pickFrameCount({ durationSec: duration }),
			),
			frameWidthPx: DEFAULT_STRIP_FRAME_HEIGHT_PX * 2,
			frameAspectRatio: 2,
			sourceDurationSec: duration,
		},
		DEFAULT_STRIP_FRAME_HEIGHT_PX,
	);
	return { url, sourceEndSec: duration / plan.frameCount };
}

const fileVersions = new WeakMap<File, number>();
let nextFileVersion = 0;
const metadataVersions = new WeakMap<object, number>();
let nextMetadataVersion = 0;

function thumbnailMetadataVersion(value: unknown): number {
	if (typeof value !== "object" || value === null) return 0;
	let version = metadataVersions.get(value);
	if (version === undefined) {
		version = ++nextMetadataVersion;
		metadataVersions.set(value, version);
	}
	return version;
}

/** Source identity and sampler metadata, never clip trim, zoom or display URLs. */
export function thumbnailSourceKey({ asset }: { asset: MediaAsset }): string {
	const { source, panoramic } = asset;
	let sourceVersion: string;
	if (source.kind === "file") {
		let version = fileVersions.get(source.file);
		if (version === undefined) {
			version = ++nextFileVersion;
			fileVersions.set(source.file, version);
		}
		sourceVersion = `file:${version}:${source.file.size}:${source.file.lastModified}`;
	} else {
		sourceVersion = JSON.stringify(source);
	}
	// Metadata/telemetry is immutable: identity versions never traverse IMU or pose buffers.
	return `${sourceVersion}:${JSON.stringify([
		asset.id,
		asset.name,
		asset.type,
		asset.size,
		asset.lastModified,
		asset.width,
		asset.height,
		asset.dimensionSpace,
		asset.duration,
		asset.fps,
		asset.rotation,
		panoramic?.projection,
		panoramic?.needsStitching,
		panoramic?.sourceDevice,
		panoramic?.trackCount,
		panoramic?.needsStitching ? asset.telemetryFingerprint : undefined,
		thumbnailMetadataVersion(asset.gyro),
		thumbnailMetadataVersion(asset.decodeStrategy),
	])}`;
}

type Atlas = HTMLCanvasElement | OffscreenCanvas;
type AtlasContext =
	| CanvasRenderingContext2D
	| OffscreenCanvasRenderingContext2D;

type Build = {
	asset: MediaAsset;
	sourceKey: string;
	generation: number;
	refs: number;
	atlas: Atlas | null;
	context: AtlasContext | null;
	atlasBytes: number;
	plan: AssetThumbnailPlan | null;
	workerPlan: AssetThumbnailPlan | null;
	mask: boolean[];
	count: number;
	complete: boolean;
	failed: boolean;
	snapshot: ThumbnailStrip | null;
	run: BuildRun | null;
};

type BuildRun = {
	controller: AbortController;
	generation: number;
	reservedBytes: number;
	planned: boolean;
};

type StitchedCover = {
	key: string;
	controller: AbortController;
	result: Promise<string>;
	users: number;
	ready: boolean;
};

/** Main owns demand and bounded small-image blits; cold production is Worker-only. */
export class ThumbnailStripCache {
	private readonly builds = new Map<string, Build>();
	private readonly stitchedCovers = new Map<string, StitchedCover>();
	private readonly listeners = new Map<string, Set<() => void>>();
	private readonly dirty = new Set<string>();
	private notifyScheduled = false;
	private bytes = 0;

	constructor(private readonly stream = streamAssetThumbnails) {}

	subscribeMediaId({
		mediaId,
		listener,
	}: {
		mediaId: string;
		listener: () => void;
	}): () => void {
		let listeners = this.listeners.get(mediaId);
		if (!listeners) {
			listeners = new Set();
			this.listeners.set(mediaId, listeners);
		}
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) this.listeners.delete(mediaId);
		};
	}

	peek({
		mediaId,
		sourceKey,
	}: {
		mediaId: string;
		sourceKey?: string;
	}): ThumbnailStrip | null {
		const build = this.builds.get(mediaId);
		if (
			!build?.plan ||
			build.generation !== getThumbnailWorkerGeneration() ||
			(sourceKey && build.sourceKey !== sourceKey)
		)
			return null;
		if (!build.snapshot) {
			build.snapshot = {
				atlas: build.atlas,
				plan: build.plan,
				complete: build.complete,
				sampledCount: build.count,
				sampledMask: build.mask,
			};
		}
		return build.snapshot;
	}

	/** One retain per actually visible consumer; releasing the last aborts unfinished work. */
	retain({
		asset,
		sourceKey = thumbnailSourceKey({ asset }),
	}: {
		asset: MediaAsset;
		sourceKey?: string;
	}): () => void {
		if (asset.type !== "video") return () => {};
		let build = this.builds.get(asset.id);
		if (build && build.sourceKey !== sourceKey) {
			this.remove(build);
			build = undefined;
		}
		if (!build) {
			build = {
				generation: getThumbnailWorkerGeneration(),
				asset,
				sourceKey,
				refs: 0,
				atlas: null,
				context: null,
				atlasBytes: 0,
				plan: null,
				workerPlan: null,
				mask: [],
				count: 0,
				complete: false,
				failed: false,
				snapshot: null,
				run: null,
			};
			this.builds.set(asset.id, build);
			this.changed(build);
		}
		if (build.refs === 0 && build.failed) {
			build.failed = false;
			build.complete = false;
			this.changed(build);
		}
		build.refs++;
		this.pump();
		const retained = build;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			retained.refs--;
			if (retained.refs === 0 && !retained.complete)
				retained.run?.controller.abort();
			this.pump();
		};
	}

	clearSource({ mediaId }: { mediaId: string }): void {
		this.stitchedCovers.get(mediaId)?.controller.abort();
		this.stitchedCovers.delete(mediaId);
		const build = this.builds.get(mediaId);
		if (build) this.remove(build);
		this.pump();
	}

	clearAll(): void {
		for (const cover of this.stitchedCovers.values()) cover.controller.abort();
		this.stitchedCovers.clear();
		for (const build of this.builds.values()) this.remove(build);
	}

	/** A surface or decode-backend change retires work while retaining decoded pixels. */
	invalidateWorker(preserveAtlas = false): void {
		const generation = getThumbnailWorkerGeneration();
		for (const build of this.builds.values()) {
			if (!preserveAtlas && build.refs === 0) {
				this.remove(build);
				continue;
			}
			build.run?.controller.abort();
			if (!preserveAtlas) this.releaseAtlas(build);
			const wasFailed = build.failed;
			const wasComplete = build.complete;
			build.generation = generation;
			if (!preserveAtlas || wasFailed) build.complete = false;
			build.failed = false;
			if (!preserveAtlas || wasFailed || build.complete !== wasComplete)
				this.changed(build);
		}
		this.pump();
	}

	private pump(): void {
		for (const build of this.builds.values()) {
			if (build.refs === 0 || build.run || build.complete || build.failed)
				continue;
			const reservation = MAX_ATLAS_BYTES - build.atlasBytes;
			if (this.bytes + reservation > THUMBNAIL_ATLAS_PIXEL_BYTES) {
				for (const unused of this.builds.values()) {
					if (unused.refs === 0) this.remove(unused);
					if (this.bytes + reservation <= THUMBNAIL_ATLAS_PIXEL_BYTES) break;
				}
			}
			if (this.bytes + reservation > THUMBNAIL_ATLAS_PIXEL_BYTES) continue;
			const run: BuildRun = {
				controller: new AbortController(),
				generation: getThumbnailWorkerGeneration(),
				reservedBytes: reservation,
				planned: false,
			};
			this.bytes += reservation;
			build.run = run;
			void this.consume(build, run);
		}
	}

	/** The library and the first stitched strip sample share one source decode. */
	async stitchedCover({
		asset,
		signal,
	}: {
		asset: MediaAsset;
		signal: AbortSignal;
	}): Promise<string> {
		signal.throwIfAborted();
		const savedUrl = savedStitchedCoverUrl(asset);
		if (savedUrl) return savedUrl;

		const key = thumbnailSourceKey({ asset });
		const mediaId = asset.id;
		let entry = this.stitchedCovers.get(mediaId);
		if (entry?.key !== key) {
			entry?.controller.abort();
			const controller = new AbortController();
			entry = {
				key,
				controller,
				users: 0,
				ready: false,
				result: this.sampleStitchedCover(asset, controller.signal),
			};
			const created = entry;
			this.stitchedCovers.set(mediaId, created);
			void created.result.then(
				() => {
					created.ready = true;
					// Keep a few recent results during the asynchronous media patch.
					for (const [id, cover] of this.stitchedCovers) {
						if (this.stitchedCovers.size <= 16) break;
						if (cover.ready && cover.users === 0)
							this.stitchedCovers.delete(id);
					}
				},
				() => {
					if (this.stitchedCovers.get(mediaId) === created)
						this.stitchedCovers.delete(mediaId);
				},
			);
		}
		entry.users++;
		const stopped = Promise.withResolvers<never>();
		const abort = () => stopped.reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		try {
			signal.throwIfAborted();
			return await Promise.race([entry.result, stopped.promise]);
		} finally {
			signal.removeEventListener("abort", abort);
			if (
				--entry.users === 0 &&
				!entry.ready &&
				this.stitchedCovers.get(mediaId) === entry
			) {
				this.stitchedCovers.delete(mediaId);
				entry.controller.abort();
			}
		}
	}

	private async sampleStitchedCover(asset: MediaAsset, signal: AbortSignal) {
		for await (const event of this.stream({
			asset,
			signal,
			targetFrameCount: 1,
			frameHeight: DEFAULT_STRIP_FRAME_HEIGHT_PX,
		})) {
			if (event.type !== "frame") continue;
			const { bitmap } = event;
			try {
				signal.throwIfAborted();
				if (
					bitmap.width <= 0 ||
					bitmap.height <= 0 ||
					bitmap.height > DEFAULT_STRIP_FRAME_HEIGHT_PX
				)
					throw new Error("Invalid panorama cover dimensions");
				return renderThumbnailDataUrl({
					width: bitmap.width,
					height: bitmap.height,
					draw: ({ context, width, height }) =>
						context.drawImage(bitmap, 0, 0, width, height),
				});
			} finally {
				bitmap.close();
			}
		}
		throw new Error("Panorama cover stream completed without a frame");
	}

	private async loadStitchedCover(asset: MediaAsset, signal: AbortSignal) {
		try {
			const url = await this.stitchedCover({ asset, signal });
			signal.throwIfAborted();
			const image = new Image();
			image.src = url;
			await image.decode();
			signal.throwIfAborted();
			if (
				image.naturalHeight > 0 &&
				image.naturalWidth === 2 * image.naturalHeight
			)
				return image;
		} catch (error) {
			signal.throwIfAborted();
			console.warn("[thumbnail-cache] stitched cover unavailable", error);
		}
		return undefined;
	}

	private async consume(build: Build, run: BuildRun): Promise<void> {
		const current = () =>
			this.builds.get(build.asset.id) === build &&
			build.run === run &&
			build.refs > 0 &&
			!run.controller.signal.aborted &&
			run.generation === getThumbnailWorkerGeneration();
		try {
			const resume =
				build.workerPlan && build.count > 0
					? {
							plan: build.workerPlan,
							missing: build.mask.flatMap((sampled, index) =>
								sampled ? [] : [index],
							),
						}
					: undefined;
			const cover =
				build.asset.panoramic?.needsStitching &&
				(typeof OffscreenCanvas !== "undefined" ||
					typeof document !== "undefined")
					? await this.loadStitchedCover(build.asset, run.controller.signal)
					: undefined;
			if (!current()) return;
			for await (const event of this.stream({
				asset: build.asset,
				hasStitchedCover: cover ? true : undefined,
				targetFrameCount: pickFrameCount({ durationSec: build.asset.duration }),
				frameHeight: DEFAULT_STRIP_FRAME_HEIGHT_PX,
				resume,
				signal: run.controller.signal,
			})) {
				if (event.type === "frame") {
					try {
						if (!current()) break;
						const plan = build.plan;
						if (
							!run.planned ||
							!plan ||
							!Number.isInteger(event.frameIndex) ||
							event.frameIndex < 0 ||
							event.frameIndex >= plan.frameCount ||
							event.bitmap.width <= 0 ||
							event.bitmap.width > MAX_STRIP_ATLAS_DIMENSION_PX ||
							event.bitmap.height <= 0 ||
							event.bitmap.height > DEFAULT_STRIP_FRAME_HEIGHT_PX
						)
							throw new Error("Invalid or oversized thumbnail frame");
						if (build.mask[event.frameIndex]) continue;
						build.context?.drawImage(
							event.bitmap,
							event.frameIndex * plan.frameWidthPx,
							0,
							plan.frameWidthPx,
							DEFAULT_STRIP_FRAME_HEIGHT_PX,
						);
						build.mask[event.frameIndex] = true;
						build.count++;
						this.changed(build);
					} finally {
						event.bitmap.close();
					}
				} else {
					if (!current()) break;
					if (event.type === "plan") {
						this.applyPlan(build, run, event.plan);
						if (
							cover &&
							build.context &&
							build.plan &&
							!build.mask[0] &&
							canSeedStitchedCover(build.asset, event.plan)
						) {
							build.context.drawImage(
								cover,
								0,
								0,
								build.plan.frameWidthPx,
								DEFAULT_STRIP_FRAME_HEIGHT_PX,
							);
							build.mask[0] = true;
							build.count++;
						}
					} else {
						if (!run.planned || build.count !== build.plan?.frameCount)
							throw new Error("Thumbnail stream completed with missing cells");
						build.complete = true;
						this.changed(build);
						return;
					}
				}
			}
			if (current())
				throw new Error("Thumbnail stream ended before completion");
		} catch (error) {
			if (current()) {
				build.failed = true;
				build.complete = true;
				this.changed(build);
				console.warn(
					`[thumbnail-cache] build failed for ${build.asset.id}:`,
					error,
				);
			}
			run.controller.abort();
		} finally {
			this.bytes -= run.reservedBytes;
			if (build.run === run) build.run = null;
			this.pump();
		}
	}

	private applyPlan(
		build: Build,
		run: BuildRun,
		plan: AssetThumbnailPlan,
	): void {
		if (run.planned) throw new Error("Thumbnail stream repeated its plan");
		if (
			!Number.isInteger(plan.frameCount) ||
			plan.frameCount < 1 ||
			plan.frameCount > MAX_FRAMES ||
			!Number.isInteger(plan.frameWidthPx) ||
			plan.frameWidthPx < 1 ||
			plan.frameWidthPx > MAX_STRIP_ATLAS_DIMENSION_PX ||
			!Number.isFinite(plan.frameAspectRatio) ||
			plan.frameAspectRatio <= 0 ||
			!Number.isFinite(plan.sourceDurationSec) ||
			plan.sourceDurationSec < 0
		)
			throw new Error("Invalid or oversized thumbnail plan");
		// Keep source-time sampling intact; narrower atlas cells avoid an unbounded long edge.
		const frameWidthPx = Math.min(
			plan.frameWidthPx,
			Math.floor(MAX_STRIP_ATLAS_DIMENSION_PX / plan.frameCount),
		);
		if (!build.workerPlan || !sameThumbnailPlan(build.workerPlan, plan)) {
			this.releaseAtlas(build);
			const width = frameWidthPx * plan.frameCount;
			const canvas =
				typeof OffscreenCanvas !== "undefined"
					? new OffscreenCanvas(width, DEFAULT_STRIP_FRAME_HEIGHT_PX)
					: typeof document !== "undefined"
						? document.createElement("canvas")
						: null;
			if (canvas) {
				canvas.width = width;
				canvas.height = DEFAULT_STRIP_FRAME_HEIGHT_PX;
				try {
					build.context =
						"ownerDocument" in canvas
							? canvas.getContext("2d")
							: canvas.getContext("2d");
					if (!build.context)
						throw new Error("Cannot allocate thumbnail atlas context");
				} catch (error) {
					canvas.width = 0;
					canvas.height = 0;
					throw error;
				}
				build.atlas = canvas;
				build.atlasBytes = width * DEFAULT_STRIP_FRAME_HEIGHT_PX * 4;
				this.bytes += build.atlasBytes;
			}
			build.plan = { ...plan, frameWidthPx };
			build.workerPlan = plan;
			build.mask = new Array(plan.frameCount).fill(false);
		}
		this.bytes -= run.reservedBytes;
		run.reservedBytes = 0;
		run.planned = true;
		this.changed(build);
	}

	private releaseAtlas(build: Build): void {
		if (build.atlas) {
			build.atlas.width = 0;
			build.atlas.height = 0;
		}
		this.bytes -= build.atlasBytes;
		build.atlasBytes = 0;
		build.atlas = null;
		build.context = null;
		build.plan = null;
		build.workerPlan = null;
		build.mask = [];
		build.count = 0;
		build.snapshot = null;
	}

	private remove(build: Build): void {
		build.run?.controller.abort();
		this.releaseAtlas(build);
		this.builds.delete(build.asset.id);
		this.changed(build);
	}

	private changed(build: Build): void {
		build.snapshot = null;
		this.dirty.add(build.asset.id);
		if (this.notifyScheduled) return;
		this.notifyScheduled = true;
		const flush = () => {
			this.notifyScheduled = false;
			const dirty = [...this.dirty];
			this.dirty.clear();
			for (const mediaId of dirty)
				for (const listener of this.listeners.get(mediaId) ?? []) listener();
		};
		if (typeof requestAnimationFrame !== "undefined")
			requestAnimationFrame(flush);
		else setTimeout(flush, 0);
	}
}

export const thumbnailStripCache = new ThumbnailStripCache();
subscribeThumbnailWorkerLifecycle((preserveAtlas) =>
	thumbnailStripCache.invalidateWorker(preserveAtlas),
);
