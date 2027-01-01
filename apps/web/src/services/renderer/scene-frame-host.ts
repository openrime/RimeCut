import type { RenderFrameContext } from "@rimecut/api/plugin";
import { PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID } from "@rimecut/panorama-contract";
import { projectCoverStitchOverride } from "./project-cover-stitch";
import { loadLutAsset } from "@/lib/luts/assets";
import {
	findCoveringAnchorVideo,
	findExplicitAnchorVideo,
} from "@/lib/gauge/anchor-resolution";
import { hasMotionAttitudeData } from "@/lib/gauge/motion-attitude";
import { buildViewChannels } from "@/lib/gauge/channels-movement";
import {
	ensureGaugeChannels,
	peekGaugeChannels,
} from "@/lib/gauge/data-service";
import type { MediaAsset } from "@/lib/media/types";
import { usesX5SourceGamma22 } from "@/lib/media/video-upload-transfer";
import type {
	FrameReadback,
	PrepareTextureRegistration,
	RenderPrepareContext,
	ProgramPassSubmission,
	RenderFramePresentedContext,
} from "@rimecut/api";
import { TIMELINE_SOURCE_OWNER, sourceInstanceKey } from "@rimecut/api/plugin";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import {
	getCachedPixelMaskAsset,
	loadPixelMaskAsset,
} from "@/lib/pixelmask/assets";
import {
	resolveMovementDiscreteParam,
	resolveMovementParam,
} from "@/lib/movement/evaluator";
import type {
	GaugeElement,
	SceneTracks,
	VideoElement,
} from "@/lib/timeline/types";
import {
	TICKS_PER_SECOND,
	mediaTimeToSeconds,
	roundMediaTime,
} from "@/lib/wasm";
import {
	transitionsRegistry,
	resolveTransitionUniforms,
} from "@/lib/transitions";
import type { PartState } from "@/lib/gauge/driver-engine";
import { getGaugeDefinition } from "@/lib/gauge/gauge-catalog";
import type { FrameContribution } from "./scene-builder";
import { Canvas2dPreviewCompositor } from "./canvas2d-preview-compositor";
import { createOffscreenCanvas } from "./canvas-utils";
import {
	compositorHost,
	type RendererCompositor,
	type RunProgramPassesOptions,
} from "./compositor/compositor-host";
import {
	namespaceIndependentFrame,
	scopePassIdentity,
	scopeTextureIds,
} from "./compositor/independent-frame";
import type {
	FrameDescriptor,
	LayerDescriptor,
	TextureUploadDescriptor,
	VideoFrameTextureDescriptor,
} from "./compositor/types";
import {
	readPreparedPanoramaSphere,
	type PanoramaSphereTarget,
} from "./panorama-sphere-frame";
import type { EffectPass } from "@/lib/effects/types";
import {
	buildSceneFrame,
	resolveSceneFrameMetadata,
	type OwnPreparedFrameResource,
	type PixelMaskMaterial,
	type PreparedSceneFrame,
	type SceneFrameDiagnostic,
	type SceneFrameMetadata,
	type SceneFrameMetadataEntry,
	type SceneFrameRequest,
	type SceneFrameTransitionMetadata,
	type SceneTextureMaterializers,
	type SceneTextureRequest,
} from "./scene-frame-adapter";
import {
	resolveMotionGauge,
	type MotionGaugePoseSampler,
	type MotionGaugeStatuses,
} from "./motion-gauge";
import { loadImageSource } from "./nodes/image-node";
import { loadStickerSource } from "./nodes/sticker-node";
import {
	computeGaugeStates,
	rasterizeGaugeBitmap,
	releaseGaugeBitmapNamespace,
	sampleGaugeInputs,
	type GaugeNodeParams,
} from "./nodes/gauge-node";
import {
	needsPanoramaAnalysisLuma,
	getRendererVideoCache,
} from "./video-cache-resolver";
import type {
	RendererVideoCache,
	RendererVideoFrame,
} from "./video-cache-resolver";
import { PreviewCaptureQueue } from "./preview-capture-queue";
import {
	attachSourceFrames,
	frameSourceObservations,
} from "./source-frame-observation";

export type PanoramaPreviewOverrides = ReadonlyMap<
	string,
	Partial<Record<"pan" | "tilt" | "roll" | "fov" | "distortion", number>> & {
		inspection?: string;
	}
>;

type JsonRecord = Record<string, unknown>;

export interface PrepareHostSceneFrameOptions {
	/** Snapshot by the host at prepare start; metadata only. */
	readonly previewSessionId?: string;
	readonly resources: HostSceneResources;
	/** Reusable rasterizer owned by the host; never created per frame. */
	readonly rasterizer?: SceneTextureMaterializers["rasterizer"];
	/** Plugin runtimes (gyro, panorama) resolved by the caller. */
	readonly frameContributions?: readonly FrameContribution[];
	readonly projectId?: string;
	/**
	 * Exact decode is required for export/capture. Preview keeps the
	 * synchronous cache path so a stalled seek never blocks presentation.
	 */
	readonly exact?: boolean;
	/** Presentation-only panorama overrides; geometry stays Rust-owned. */
	readonly panoramaPreviewOverrides?: PanoramaPreviewOverrides;
	readonly independentWebCover?: boolean;
	readonly panoramaSphere?: PanoramaSphereTarget;
	readonly motionGaugePoseSampler?: MotionGaugePoseSampler;
	readonly strictMotionGauges?: boolean;
	readonly panoramaOutputTapRequested?: boolean;
	/**
	 * No-GPU preview: composite nested scenes with Canvas2D instead of the
	 * WebGPU compositor. Unsupported effects/masks are surfaced as diagnostics.
	 */
	readonly canvas2d?: boolean;
	/** Host hook used by the Worker to prepare gyro from Rust metadata. */
	readonly prepareMetadata?: (
		metadata: SceneFrameMetadata,
	) => Promise<void> | void;
	/** Stable Worker playback identity used to accept a capture across frames. */
	readonly previewCaptureKey?: string;
	/**
	 * Run provider passes in their own offscreen submission (no present, no
	 * chain advance) and return their readbacks. Powers same-frame prepare and
	 * presented-frame feedback through the common host interface.
	 */
	readonly runProgramPasses?: (
		submission: ProgramPassSubmission,
		textures?: readonly TextureUploadDescriptor[],
		options?: RunProgramPassesOptions,
	) => Promise<readonly FrameReadback[]>;
	/** Job-scoped video cache override (used by offline native export so it
	 * decodes into its own isolated GPU sessions without touching preview). */
	readonly videoCache?: RendererVideoCache;
}

type SceneTracksSource = {
	readonly tracks: SceneTracks;
	readonly payload: JsonRecord;
};

/**
 * The Rust owner receives either the raw scene payload or the portable
 * wrapper (`scenePayload`/`payload`); mirror its unwrapping so nested mask and
 * gauge lookups see the same scene object.
 */
function unwrapScenePayload(payload: unknown): JsonRecord {
	const outerCandidate =
		typeof payload === "object" &&
		payload !== null &&
		!Array.isArray(payload) &&
		typeof (payload as JsonRecord).scenePayload === "object" &&
		(payload as JsonRecord).scenePayload !== null
			? (payload as JsonRecord).scenePayload
			: payload;
	const inner =
		typeof outerCandidate === "object" &&
		outerCandidate !== null &&
		!Array.isArray(outerCandidate) &&
		typeof (outerCandidate as JsonRecord).payload === "object" &&
		(outerCandidate as JsonRecord).payload !== null
			? (outerCandidate as JsonRecord).payload
			: outerCandidate;
	return typeof inner === "object" && inner !== null && !Array.isArray(inner)
		? (inner as JsonRecord)
		: {};
}

function sceneTracksFromPayload(payload: unknown): SceneTracksSource {
	const scene = unwrapScenePayload(payload);
	const tracks =
		typeof scene.tracks === "object" && scene.tracks !== null
			? (scene.tracks as JsonRecord)
			: undefined;
	if (
		!tracks ||
		typeof tracks.main !== "object" ||
		tracks.main === null ||
		!Array.isArray(tracks.overlay)
	) {
		throw new Error(
			"Scene payload has no portable tracks for texture resources",
		);
	}
	return {
		payload: scene,
		tracks: {
			...(tracks as unknown as SceneTracks),
			main: tracks.main as unknown as SceneTracks["main"],
			overlay: tracks.overlay as unknown as SceneTracks["overlay"],
		},
	};
}

function mediaMapFor(
	assets: readonly MediaAsset[],
	requested: SceneFrameRequest["media"],
): NonNullable<SceneFrameRequest["media"]> {
	const media: Record<
		string,
		{ width: number; height: number; rotation: number }
	> = {};
	for (const asset of assets) {
		let width = Number(asset.width);
		let height = Number(asset.height);
		if (!Number.isFinite(width) || !Number.isFinite(height)) continue;
		if (width <= 0 || height <= 0) continue;
		// Persisted Web metadata uses display axes. Rust scene requests use
		// coded axes, independently of source locator or selected decoder.
		const rotation = Number(asset.rotation ?? 0);
		const normalizedRotation = ((rotation % 360) + 360) % 360;
		if (
			asset.dimensionSpace !== "coded" &&
			(normalizedRotation === 90 || normalizedRotation === 270)
		) {
			[width, height] = [height, width];
		}
		media[asset.id] = {
			width: Math.round(width),
			height: Math.round(height),
			rotation: normalizedRotation === 0 ? 0 : normalizedRotation,
		};
	}
	if (!requested) return media;
	const merged: Record<
		string,
		{ width: number; height: number; rotation: number }
	> = {
		...media,
	};
	for (const [id, value] of Object.entries(requested)) {
		merged[id] = {
			width: value.width,
			height: value.height,
			rotation: value.rotation,
		};
	}
	return merged;
}

function tickSeconds(ticks: number): number {
	return mediaTimeToSeconds({ time: roundMediaTime({ time: ticks }) });
}

function textureWidth(value: unknown, fallback: number): number {
	const width = Number(value);
	return Number.isFinite(width) && width > 0 ? Math.round(width) : fallback;
}

function textureHeight(value: unknown, fallback: number): number {
	const height = Number(value);
	return Number.isFinite(height) && height > 0 ? Math.round(height) : fallback;
}

/** Frame variants a renderer video cache may return for one occurrence. */
type DecodedSample = RendererVideoFrame;

type SourceTextureDescriptor = Extract<
	TextureUploadDescriptor,
	{ kind: "external" | "video-frame" | "native-texture" | "placeholder" }
>;

/**
 * 2x2 fully transparent stand-in for a video texture that is not decoded
 * yet this frame (cold pipeline entry during playback). Preserves the
 * descriptor/texture 1:1 contract while rendering the clip invisible.
 */
function transparentPlaceholderDescriptor(
	id: string,
): Extract<
	TextureUploadDescriptor,
	{ kind: "external" | "video-frame" | "native-texture" | "placeholder" }
> {
	const offscreenAvailable = typeof OffscreenCanvas !== "undefined";
	const documentAvailable =
		typeof document !== "undefined" && document.createElement !== undefined;
	if (!offscreenAvailable && !documentAvailable) {
		// Environments without any canvas (workers in tests): degrade to a
		// zero-size placeholder source; the compositor draws nothing for it.
		return {
			kind: "placeholder",
			id,
			source: { width: 0, height: 0 } as unknown as CanvasImageSource,
			width: 0,
			height: 0,
		};
	}
	const canvas = offscreenAvailable
		? new OffscreenCanvas(2, 2)
		: document.createElement("canvas");
	canvas.width = 2;
	canvas.height = 2;
	const context = canvas.getContext("2d") as
		| CanvasRenderingContext2D
		| OffscreenCanvasRenderingContext2D
		| null;
	if (context) context.clearRect(0, 0, 2, 2);
	return {
		kind: "placeholder",
		id,
		source: canvas as unknown as CanvasImageSource,
		width: 2,
		height: 2,
	};
}

function sampleTextureDescriptor(
	id: string,
	sample: DecodedSample,
	restoreSourceGamma22: boolean,
): SourceTextureDescriptor {
	if (sample.kind === "native-texture") {
		if (typeof sample.textureId !== "string" || sample.textureId.length === 0) {
			throw new Error(`Decoded native frame for ${id} has no texture handle`);
		}
		return {
			kind: "native-texture",
			id,
			textureId: sample.textureId,
			sourceTimestampSeconds: sample.timestamp,
			width: sample.width,
			height: sample.height,
		};
	}
	if (!sample.source) {
		throw new Error(
			`Decoded ${sample.kind} frame for ${id} has no image source`,
		);
	}
	if (sample.kind === "video-frame") {
		return {
			kind: "video-frame",
			id,
			source: sample.source as VideoFrame,
			width: sample.width,
			height: sample.height,
			...(restoreSourceGamma22 ? { restoreSourceGamma22 } : {}),
		};
	}
	return {
		kind: sample.kind,
		id,
		source: sample.source,
		width: sample.width,
		height: sample.height,
	};
}

/**
 * Decode the authored source position once. Provider contributions and the
 * eventual texture upload both consume this same sample so sample-bound
 * corrections always match the pixels that reach the compositor.
 */
async function acquireVideoSample({
	occurrenceId,
	sourceOwner,
	sourceTime,
	asset,
	exact,
	analysisLuma,
	videoCache,
}: {
	analysisLuma?: boolean;
	occurrenceId: string;
	/** Surface that consumes these pixels; see `sourceInstanceKey`. */
	sourceOwner: string;
	sourceTime: number | undefined;
	asset: MediaAsset;
	exact: boolean;
	videoCache?: RendererVideoCache;
}): Promise<DecodedSample | null> {
	if (sourceTime === undefined) {
		throw new Error(
			`Video texture for ${occurrenceId} has no Rust source time (${asset.id})`,
		);
	}
	const cache = videoCache ?? getRendererVideoCache();
	const seconds = tickSeconds(Number(sourceTime));
	const request = {
		mediaId: asset.id,
		source: asset.source,
		time: seconds,
		// One decoder session per (surface, occurrence). The native decoder
		// republishes successive samples under one mutable texture per session,
		// so an occurrence-only key lets a cover seek, or the preview's own
		// playback, replace pixels an already-prepared frame still references.
		instanceKey: sourceInstanceKey(sourceOwner, occurrenceId),
		analysisLuma,
	};
	// Playback/non-exact requests go through getFrameAt, which dispatches by
	// playback state: sync while playing (NEVER seeks, returns null while the
	// pipeline is cold or the frame is not decoded yet), exact while paused
	// (blocking bootstrap wait). A null here is "not ready this frame", not an
	// error — the caller skips the clip and retries next frame. Blocking or
	// exact-seeking from this seam during playback is what caused the
	// per-frame oscillation (RAF stalls at every cold clip entry).
	let frame = exact
		? await cache.getExactFrameAt(request)
		: await cache.getFrameAt(request);
	if (!frame && exact) {
		// Exact cover/export capture can race the producer's final seek commit.
		// Retry the same request once; realtime preview remains non-blocking.
		frame = await cache.getExactFrameAt(request);
	}
	if (!frame) {
		if (exact) {
			throw new Error(
				`Video frame unavailable: ${asset.id} @ ${seconds}s (${occurrenceId})`,
			);
		}
		return null;
	}
	return frame;
}

/**
 * Decoder owner for one preparation (see `sourceInstanceKey`).
 *
 * A non-exact prepare reads the timeline's current tick, so it must share the
 * timeline-owned occurrence session: that is the session prewarm warms and the
 * playback clock addresses. An exact prepare (project cover, snapshot capture,
 * export, tracking) seeks the decoder to a tick of its own choosing, so it owns
 * a surface-scoped session — it can never move the preview's decoder, and the
 * preview's own playback can never replace its pixels mid-capture.
 */
function decoderOwner(options: PrepareHostSceneFrameOptions): string {
	return options.exact === true
		? options.resources.sourceOwner
		: TIMELINE_SOURCE_OWNER;
}

async function acquireVideoSamples({
	metadata,
	mediaById,
	sourceOwner,
	exact,
	videoCache,
}: {
	metadata: SceneFrameMetadata;
	mediaById: ReadonlyMap<string, MediaAsset>;
	/** Surface that consumes these pixels; see `sourceInstanceKey`. */
	sourceOwner: string;
	exact: boolean;
	videoCache?: RendererVideoCache;
}): Promise<Map<string, DecodedSample>> {
	const samples = new Map<string, DecodedSample>();
	const pending: Promise<void>[] = [];
	for (const entry of metadata.entries) {
		if (entry.type !== "video" && entry.type !== "image") continue;
		const raw = entry.raw as JsonRecord;
		const mediaId = typeof raw.mediaId === "string" ? raw.mediaId : undefined;
		const asset = mediaId ? mediaById.get(mediaId) : undefined;
		if (!asset) continue;
		// Video elements decode through the video cache; image elements only do
		// so when the asset itself is a video (mirrors the materializer).
		if (entry.type === "image" && asset.type !== "video") continue;
		pending.push(
			(async () => {
				const sample = await acquireVideoSample({
					occurrenceId: entry.occurrenceId,
					sourceOwner,
					sourceTime: entry.sourceTime,
					asset,
					exact,
					videoCache,
					analysisLuma:
						!exact &&
						needsPanoramaAnalysisLuma(
							asset,
							entry.params?.["panorama.stitchMode"],
						),
				});
				// null = "not decoded yet" on the non-exact path: skip this clip
				// for the current frame; the materializer renders its default
				// material and the next RAF pass retries.
				if (sample !== null) samples.set(entry.occurrenceId, sample);
			})(),
		);
	}
	await Promise.all(pending);
	return samples;
}

/**
 * Resource dimensions the host alone knows (gauge catalog, sticker bitmap).
 * Rust owns contain-fit and mask geometry; this only supplies the source size.
 */
async function intrinsicSizeContribution(
	entry: SceneFrameMetadataEntry,
): Promise<{ width: number; height: number } | undefined> {
	const raw = entry.raw as JsonRecord;
	if (entry.type === "gauge") {
		const gaugeId = typeof raw.gaugeId === "string" ? raw.gaugeId : undefined;
		const definition = gaugeId ? getGaugeDefinition({ gaugeId }) : undefined;
		if (!definition) return undefined;
		const width = Number(definition.size.width);
		const height = Number(definition.size.height);
		if (!(width > 0) || !(height > 0)) return undefined;
		return { width, height };
	}
	if (entry.type === "sticker") {
		const stickerId =
			typeof raw.stickerId === "string" ? raw.stickerId : undefined;
		if (!stickerId) return undefined;
		const source = await loadStickerSource({ stickerId });
		if (!(source.width > 0) || !(source.height > 0)) return undefined;
		return { width: source.width, height: source.height };
	}
	return undefined;
}

/* ------------------------------------------------------------------ */
/* Contributions                                                        */
/* ------------------------------------------------------------------ */

interface BuiltinAuxTexture {
	readonly id: string;
	readonly url: string;
}

/**
 * Auxiliary assets Rust resolved for built-in passes (for example a LUT file).
 * The host only loads bytes; shader ids, uniforms and pass order stay in Rust.
 */
function metadataEffectAuxTextures(
	entry: SceneFrameMetadataEntry,
): readonly BuiltinAuxTexture[] {
	const value = (
		entry as SceneFrameMetadataEntry & {
			readonly effectAuxTextures?: readonly BuiltinAuxTexture[];
		}
	).effectAuxTextures;
	return Array.isArray(value) ? value : [];
}

function panoramaOverride(
	overrides: PanoramaPreviewOverrides | undefined,
	elementId: string,
	propertyPath: string,
): number | undefined {
	if (!overrides || !propertyPath.startsWith("panorama.")) return undefined;
	const axis = propertyPath.slice("panorama.".length) as
		| "pan"
		| "tilt"
		| "roll"
		| "fov"
		| "distortion";
	if (
		axis !== "pan" &&
		axis !== "tilt" &&
		axis !== "roll" &&
		axis !== "fov" &&
		axis !== "distortion"
	) {
		return undefined;
	}
	return overrides.get(elementId)?.[axis];
}

function sampledVideoParams(
	entry: SceneFrameMetadataEntry,
	overrides?: PanoramaPreviewOverrides,
): JsonRecord {
	const params: JsonRecord = { ...entry.params };
	for (const key of [
		"panorama.pan",
		"panorama.tilt",
		"panorama.roll",
		"panorama.fov",
		"panorama.distortion",
	]) {
		const value = panoramaOverride(overrides, entry.elementId, key);
		if (value !== undefined) params[key] = value;
	}
	return params;
}

function contributionContext({
	entry,
	mediaAsset,
	overrides,
	panoramaSphereRequested,
	panoramaOutputTapRequested,
	outputWidth,
	outputHeight,
	surfaceId,
	sourceOwner,
	previewSessionId,
}: {
	previewSessionId?: string;
	entry: SceneFrameMetadataEntry;
	mediaAsset: MediaAsset;
	overrides?: PanoramaPreviewOverrides;
	panoramaSphereRequested: boolean;
	panoramaOutputTapRequested?: boolean;
	outputWidth: number;
	outputHeight: number;
	surfaceId: string;
	/** Surface that consumes this occurrence's pixels. */
	sourceOwner: string;
}): RenderFrameContext {
	const raw = entry.raw as JsonRecord;
	const params = sampledVideoParams(entry, overrides);
	const movements = Array.isArray(raw.movements)
		? (raw.movements as never)
		: undefined;
	const animations =
		typeof raw.animations === "object" && raw.animations !== null
			? (raw.animations as JsonRecord)
			: undefined;
	return {
		params,
		previewSessionId,
		mediaAsset: mediaAsset as unknown as Record<string, unknown>,
		panoramaSphereRequested,
		panoramaOutputTapRequested,
		surfaceId,
		sourceInstanceKey: sourceInstanceKey(sourceOwner, entry.occurrenceId),
		outputWidth,
		outputHeight,
		animations: animations as never,
		resolveParam: (propertyPath, localTime, fallback) => {
			const override = panoramaOverride(
				overrides,
				entry.elementId,
				propertyPath,
			);
			if (override !== undefined) return override;
			return resolveMovementParam({
				movements,
				animations,
				propertyPath,
				localTime,
				fallbackValue: fallback,
			});
		},
		resolveDiscreteParam: (propertyPath, localTime, fallback) =>
			resolveMovementDiscreteParam({
				movements,
				propertyPath,
				localTime,
				fallbackValue: fallback,
			}),
	};
}

function sourceTextureId(entry: SceneFrameMetadataEntry): string {
	// Rust's occurrence-scoped source texture ID. The host exposes it to
	// providers with the surface namespace in front (`<surface><rust id>`), so
	// the same occurrence can be prepared by preview, cover and export without
	// sharing one compositor store entry.
	return `source:${entry.occurrenceId}:${entry.type}`;
}

function videoSourceDimensions(
	texture: SceneTextureRequest,
	asset: MediaAsset | undefined,
): { width: number; height: number } {
	return {
		width: textureWidth(asset?.width, textureWidth(texture.width, 1)),
		height: textureHeight(asset?.height, textureHeight(texture.height, 1)),
	};
}

function auxDescriptor({
	providerResources,
	id,
	source,
	width,
	height,
	restoreSourceGamma22,
}: {
	providerResources: Map<string, TextureUploadDescriptor>;
	id: string;
	source: unknown;
	width: number;
	height: number;
	restoreSourceGamma22: boolean;
}): void {
	const frame =
		typeof source === "object" && source !== null
			? (source as JsonRecord)
			: undefined;
	if (frame && typeof frame.kind === "string") {
		switch (frame.kind) {
			case "video-frame":
				providerResources.set(id, {
					kind: "video-frame",
					id,
					source: frame.source as VideoFrame,
					width,
					height,
					...(restoreSourceGamma22 ? { restoreSourceGamma22 } : {}),
				});
				return;
			case "external":
				providerResources.set(id, {
					kind: "external",
					id,
					source: frame.source as CanvasImageSource,
					width,
					height,
				});
				return;
			case "native-texture":
				providerResources.set(id, {
					kind: "native-texture",
					id,
					textureId: String(frame.textureId),
					...(typeof frame.timestamp === "number" &&
					Number.isFinite(frame.timestamp)
						? { sourceTimestampSeconds: frame.timestamp }
						: {}),
					width,
					height,
				});
				return;
			case "placeholder":
				providerResources.set(id, {
					kind: "placeholder",
					id,
					source: frame.source as CanvasImageSource,
					width,
					height,
				});
				return;
			default:
				break;
		}
	}
	const videoFrame =
		typeof VideoFrame !== "undefined" && source instanceof VideoFrame;
	providerResources.set(
		id,
		videoFrame
			? {
					kind: "video-frame",
					id,
					source: source as VideoFrame,
					width,
					height,
					...(restoreSourceGamma22 ? { restoreSourceGamma22 } : {}),
				}
			: {
					kind: "external",
					id,
					source: source as CanvasImageSource,
					width,
					height,
				},
	);
}

/**
 * Turn a provider contribution into data-only JSON:
 * - resolvers run exactly once, with Rust-provided source/local time and dims;
 * - aux VideoFrame/CanvasImageSource handles move into the host upload map;
 * - the recipe keeps only a `provider` texture descriptor referencing that map.
 */
function materializeProviderOutput({
	entry,
	output,
	sample,
	providerResources,
	asset,
	exact,
	panoramaOutputTapRequested,
	scope,
	sourceOwner,
}: {
	entry: SceneFrameMetadataEntry;
	output: JsonRecord;
	sample?: DecodedSample;
	providerResources: Map<string, TextureUploadDescriptor>;
	asset?: MediaAsset;
	exact: boolean;
	panoramaOutputTapRequested?: boolean;
	/** Compositor surface scope for provider-visible identity. */
	scope: string;
	/** Surface that consumes this occurrence's pixels. */
	sourceOwner: string;
}): JsonRecord {
	const contribution: JsonRecord = {};
	// The capture payload a provider builds is validated against the texture
	// the host actually holds, so both must come from one source. The media
	// asset only states the file's nominal size; the sampler decides what was
	// decoded and uploaded, and a scaled target (project cover, nested scene)
	// produces a smaller texture than the asset declares. Prefer the sample.
	const dimensions =
		sample && sample.width > 0 && sample.height > 0
			? { width: sample.width, height: sample.height }
			: videoSourceDimensions(
					{
						id: "",
						kind: "video",
						occurrenceId: entry.occurrenceId,
						width: 0,
						height: 0,
						localTime: entry.localTime,
					},
					asset,
				);
	const resolver = output.preTransformPassResolver;
	const staticPasses = Array.isArray(output.preTransformPasses)
		? output.preTransformPasses
		: [];
	let passes: unknown[] = staticPasses;
	if (typeof resolver === "function") {
		const requestedSeconds =
			entry.sourceTime === undefined
				? undefined
				: tickSeconds(Number(entry.sourceTime));
		// Corrections follow the image that was actually decoded, not the
		// fractional authored seek position used to request it.
		const sampleSeconds =
			sample && Number.isFinite(sample.timestamp)
				? sample.timestamp
				: requestedSeconds;
		const resolved = resolver({
			sourceFrame: sample?.kind === "placeholder" ? null : (sample ?? null),
			localTime:
				sampleSeconds === undefined
					? (entry.sourceTime ?? entry.localTime)
					: roundMediaTime({ time: sampleSeconds * TICKS_PER_SECOND }),
			elementLocalTime: entry.localTime,
			instanceKey: entry.occurrenceId,
			sourceInstanceKey: sourceInstanceKey(sourceOwner, entry.occurrenceId),
			surfaceId: scope,
			sourceTextureId: `${scope}${sourceTextureId(entry)}`,
			sourcePtsUs:
				sampleSeconds === undefined ? 0 : Math.round(sampleSeconds * 1_000_000),
			sourceWidth: dimensions.width,
			sourceHeight: dimensions.height,
			exact,
		}) as unknown;
		if (!Array.isArray(resolved)) {
			throw new Error(
				`preTransformPassResolver for ${entry.occurrenceId} did not return passes`,
			);
		}
		if (resolved.length > 0) passes = resolved;
	}
	if (passes.length > 0) {
		const auxTextures: JsonRecord[] = [];
		contribution.preTransformPasses = passes.flatMap((candidate) => {
			if (typeof candidate !== "object" || candidate === null) {
				throw new Error(
					`Provider pass for ${entry.occurrenceId} is not an object`,
				);
			}
			const pass = candidate as JsonRecord;
			const clean: JsonRecord = { ...pass };
			if (
				clean.captureId === PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID &&
				!panoramaOutputTapRequested
			) {
				if (clean.captureOnly === true) return [];
				delete clean.captureId;
			}
			const rawId =
				typeof clean.auxTextureId === "string" ? clean.auxTextureId : undefined;
			const source = clean.auxTextureSource;
			if (rawId && source !== undefined) {
				const id = rawId;
				const sourceRecord =
					typeof source === "object" && source !== null
						? (source as JsonRecord)
						: undefined;
				const width = textureWidth(
					clean.auxTextureWidth,
					textureWidth(sourceRecord?.width, dimensions.width),
				);
				const height = textureHeight(
					clean.auxTextureHeight,
					textureHeight(sourceRecord?.height, dimensions.height),
				);
				auxDescriptor({
					providerResources,
					id,
					source,
					width,
					height,
					restoreSourceGamma22: usesX5SourceGamma22(asset),
				});
				clean.auxTextureId = id;
				auxTextures.push({
					id,
					kind: "provider",
					occurrenceId: entry.occurrenceId,
					localTime: entry.localTime,
					width,
					height,
					params: { resourceKey: id },
				});
			}
			delete clean.auxTextureSource;
			delete clean.auxTextureWidth;
			delete clean.auxTextureHeight;
			return [clean];
		});
		if (auxTextures.length > 0) contribution.auxTextures = auxTextures;
	}
	for (const [key, value] of Object.entries(output)) {
		if (key === "preTransformPassResolver") continue;
		if (key === "preTransformPasses") continue;
		if (value === undefined) continue;
		contribution[key] = value;
	}
	return contribution;
}

function deepEqual(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	return JSON.stringify(left) === JSON.stringify(right);
}

function assertDataOnly(value: unknown, path: string): void {
	if (typeof value === "function") {
		throw new Error(
			`Provider contribution ${path} is not data-only (function)`,
		);
	}
	if (value === null || typeof value !== "object") return;
	if (
		value instanceof Map ||
		value instanceof Set ||
		ArrayBuffer.isView(value) ||
		value instanceof ArrayBuffer ||
		(typeof VideoFrame !== "undefined" && value instanceof VideoFrame) ||
		(typeof ImageBitmap !== "undefined" && value instanceof ImageBitmap)
	) {
		throw new Error(
			`Provider contribution ${path} is not data-only (host object)`,
		);
	}
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) {
			assertDataOnly(item, `${path}[${index}]`);
		}
		return;
	}
	for (const [key, item] of Object.entries(value)) {
		assertDataOnly(item, `${path}.${key}`);
	}
}

const MERGED_ARRAY_KEYS: Record<string, true> = {
	effectPassGroups: true,
	preTransformPasses: true,
	auxTextures: true,
};

function mergeContribution(
	target: JsonRecord,
	source: JsonRecord,
	occurrenceId: string,
): void {
	for (const [key, value] of Object.entries(source)) {
		if (value === undefined) continue;
		assertDataOnly(value, `${occurrenceId}.${key}`);
		if (MERGED_ARRAY_KEYS[key]) {
			if (!Array.isArray(value)) {
				throw new Error(
					`Provider contribution ${occurrenceId}.${key} must be an array`,
				);
			}
			const existing = Array.isArray(target[key]) ? target[key] : [];
			target[key] = [...existing, ...value];
			continue;
		}
		if (target[key] === undefined) {
			target[key] = value;
			continue;
		}
		if (!deepEqual(target[key], value)) {
			throw new Error(
				`Conflicting provider contribution '${key}' for ${occurrenceId}`,
			);
		}
	}
}

function escapeOccurrencePart(part: string): string {
	return part.replaceAll("~", "~0").replaceAll("/", "~1");
}

function occurrenceKey(
	prefix: string,
	trackId: string,
	elementId: string,
): string {
	return `${prefix === "" ? "" : `${prefix}/`}${escapeOccurrencePart(
		trackId,
	)}/${escapeOccurrencePart(elementId)}`;
}

function transitionContributionKey(
	transition: SceneFrameTransitionMetadata,
	entry: SceneFrameMetadataEntry,
): string {
	const declared = transition.occurrenceId;
	if (declared.startsWith("transition:")) return declared;
	if (declared.includes("/")) return `transition:${declared}`;
	const transitionId = transition.id;
	if (!transitionId) {
		throw new Error(`Transition metadata for ${entry.occurrenceId} has no id`);
	}
	const suffix = `/${escapeOccurrencePart(entry.trackId)}/${escapeOccurrencePart(
		entry.elementId,
	)}`;
	const prefix = entry.occurrenceId.endsWith(suffix)
		? entry.occurrenceId.slice(0, -suffix.length)
		: "";
	return `transition:${occurrenceKey(prefix, entry.trackId, transitionId)}`;
}

/**
 * Rust attaches the active transition to both endpoint metadata entries. A/B
 * share the qualified contribution key, so dedupe before emitting one shader
 * + uniform set per transition.
 */
function transitionContributions(
	metadata: SceneFrameMetadata,
	request: SceneFrameRequest,
): JsonRecord {
	const contributions: JsonRecord = {};
	for (const entry of metadata.entries) {
		const transition = entry.transition;
		if (!transition) continue;
		const key = transitionContributionKey(transition, entry);
		if (contributions[key]) continue;
		const type = String(transition.type ?? "");
		if (!type) {
			throw new Error(`Transition ${key} has no provider type`);
		}
		const definition = transitionsRegistry.get(type);
		const params = transition.params ?? {};
		const progress = Number(transition.progress ?? 0);
		contributions[key] = {
			shader: definition.renderer.shader,
			uniforms: resolveTransitionUniforms({
				definition,
				transitionParams: params as never,
				progress: Number.isFinite(progress) ? progress : 0,
				width: request.width,
				height: request.height,
			}),
		};
	}
	return contributions;
}

async function effectAuxTextures({
	groups,
	entry,
	providerResources,
}: {
	groups: readonly unknown[][];
	entry: SceneFrameMetadataEntry;
	providerResources: Map<string, TextureUploadDescriptor>;
}): Promise<JsonRecord[]> {
	const auxTextures: JsonRecord[] = [];
	for (const group of groups) {
		for (const candidate of group) {
			if (typeof candidate !== "object" || candidate === null) continue;
			const pass = candidate as JsonRecord;
			const auxId = pass.auxTextureId;
			if (typeof auxId !== "string" || auxId.length === 0) continue;
			if (pass.auxTextureSource !== undefined) continue;
			if (providerResources.has(auxId)) continue;
			const url = auxId.startsWith("aux:") ? auxId.slice(4) : auxId;
			const image = await loadImageSource(url);
			providerResources.set(auxId, {
				kind: "external",
				id: auxId,
				source: image.source,
				width: image.width,
				height: image.height,
			});
			auxTextures.push({
				id: auxId,
				kind: "provider",
				occurrenceId: entry.occurrenceId,
				localTime: entry.localTime,
				width: image.width,
				height: image.height,
				params: { resourceKey: auxId },
			});
		}
	}
	return auxTextures;
}

/**
 * Materialize external assets Rust resolved for built-in passes. Rust owns the
 * pass and its `auxTextureId`; the host only loads the referenced bytes.
 */
async function builtinAuxTextureDescriptors({
	entry,
	providerResources,
}: {
	entry: SceneFrameMetadataEntry;
	providerResources: Map<string, TextureUploadDescriptor>;
}): Promise<JsonRecord[]> {
	const textures: JsonRecord[] = [];
	for (const reference of metadataEffectAuxTextures(entry)) {
		if (
			typeof reference.id !== "string" ||
			reference.id.length === 0 ||
			typeof reference.url !== "string" ||
			reference.url.length === 0
		) {
			continue;
		}
		const existing = providerResources.get(reference.id);
		if (existing && existing.kind === "lut3d") {
			// A 3D LUT is not a frame texture: it rides the effect pipeline.
			continue;
		}
		if (existing) {
			// A shared asset (for example one LUT used by two clips) is loaded
			// once; every occurrence still needs its own texture reference for
			// the Rust frame it contributes to.
			textures.push({
				id: reference.id,
				kind: "provider",
				occurrenceId: entry.occurrenceId,
				localTime: entry.localTime,
				width: existing.width,
				height: existing.height,
				params: { resourceKey: reference.id },
			});
			continue;
		}
		const image = await loadImageSource(reference.url);
		providerResources.set(reference.id, {
			kind: "external",
			id: reference.id,
			source: image.source,
			width: image.width,
			height: image.height,
		});
		textures.push({
			id: reference.id,
			kind: "provider",
			occurrenceId: entry.occurrenceId,
			localTime: entry.localTime,
			width: image.width,
			height: image.height,
			params: { resourceKey: reference.id },
		});
	}
	return textures;
}

/** True when a provider pass samples this frame's secondary texture. */
function passSamplesFrameAux(pass: Readonly<Record<string, unknown>>): boolean {
	const textures = pass.textures;
	if (!Array.isArray(textures)) return false;
	return textures.some((binding) => {
		if (typeof binding !== "object" || binding === null) return false;
		if (!("texture" in binding)) return false;
		const reference: unknown = binding.texture;
		return (
			typeof reference === "object" &&
			reference !== null &&
			"kind" in reference &&
			reference.kind === "frame-aux"
		);
	});
}

/**
 * A provider submission samples the rear lens through `frame-aux`. Bind the
 * concrete rear id registered for THIS frame onto each such pass so the
 * compositor never has to guess from a submission-level fallback. When no
 * rear was registered the submission is refused: the provider's missing
 * upload must stay visible instead of being masked by whatever auxiliary the
 * compositor still holds.
 */
function bindFrameAuxPasses(
	passes: ProgramPassSubmission["passes"],
	auxTextureId: string | undefined,
	occurrenceId: string,
): ProgramPassSubmission["passes"] {
	const unbound: string[] = [];
	const bound = passes.map((pass) => {
		if (!passSamplesFrameAux(pass)) return pass;
		const declared = pass.auxTextureId;
		if (
			typeof declared === "string" &&
			declared !== "" &&
			declared !== "frame-aux"
		) {
			return pass;
		}
		if (!auxTextureId) {
			unbound.push(typeof pass.shader === "string" ? pass.shader : "pass");
			return pass;
		}
		return { ...pass, auxTextureId };
	});
	if (unbound.length > 0) {
		throw new Error(
			`Submission for ${occurrenceId} samples frame-aux (${unbound.join(
				", ",
			)}) but no rear texture was registered for this frame`,
		);
	}
	return bound;
}

/** Host-side submission index; identical semantics on preview, export and worker paths. */
let nextFrameSubmissionIndex = 0;

/** Keep this surface's readbacks and restore the ids the provider declared. */
function stripScopedReadbacks(
	readbacks: readonly FrameReadback[],
	scope: string,
): readonly FrameReadback[] {
	return readbacks.flatMap((readback) =>
		readback.id.startsWith(scope)
			? [{ ...readback, id: readback.id.slice(scope.length) }]
			: [],
	);
}

/** What presentation feedback a prepared frame owes its providers. */
export interface FramePresentationPlan {
	readonly frameIndex: number;
	/**
	 * Compositor surface this frame belongs to. Providers key their per-surface
	 * state (sessions, GPU resources, readbacks) by it so two surfaces preparing
	 * the same occurrence never feed each other's results back.
	 */
	readonly surfaceId: string;
	readonly entries: readonly {
		readonly instanceKey: string;
		readonly sourcePtsUs: number;
		/** This frame's host source texture id (never the occurrence key). */
		readonly sourceTextureId: string;
		readonly sourceWidth: number;
		readonly sourceHeight: number;
		/** Rear/aux texture the prepare stage registered, when present. */
		readonly auxTextureId?: string;
	}[];
}

const preparedFramePlans = new WeakMap<object, FramePresentationPlan>();

export function preparedFramePlan(
	prepared: object,
): FramePresentationPlan | undefined {
	return preparedFramePlans.get(prepared);
}

/**
 * Dispatch presented-frame feedback for a frame that actually reached the
 * canvas and await all async `render.framePresented` handlers. Used by offline
 * export so post-frame provider feedback passes finish before export frame
 * textures or session program resources are retired.
 */
export async function dispatchFramePresentedAsync(
	prepared: object,
	presented: boolean,
	runProgramPasses?: (
		submission: ProgramPassSubmission,
	) => Promise<readonly FrameReadback[]>,
): Promise<void> {
	const plan = preparedFramePlans.get(prepared);
	if (!plan) return;
	const pending: Promise<unknown>[] = [];
	for (const entry of plan.entries) {
		const ctx: RenderFramePresentedContext = {
			instanceKey: entry.instanceKey,
			surfaceId: plan.surfaceId,
			sourceTextureId: entry.sourceTextureId,
			mediaAsset: {},
			params: {},
			frameIndex: plan.frameIndex,
			sourcePtsUs: entry.sourcePtsUs,
			presented,
			...(runProgramPasses
				? {
						submitPasses: async (passes: ProgramPassSubmission["passes"]) => {
							const readbacks = await runProgramPasses({
								instanceKey: entry.instanceKey,
								frameIndex: plan.frameIndex,
								sourceTextureId: entry.sourceTextureId,
								sourceWidth: entry.sourceWidth,
								sourceHeight: entry.sourceHeight,
								...(entry.auxTextureId
									? { auxTextureId: entry.auxTextureId }
									: {}),
								passes: bindFrameAuxPasses(
									passes,
									entry.auxTextureId,
									entry.instanceKey,
								).map((pass) => scopePassIdentity(pass, plan.surfaceId)),
							});
							return stripScopedReadbacks(readbacks, plan.surfaceId);
						},
					}
				: {}),
		};
		pending.push(
			injectionDispatcher
				.dispatchAsync("render.framePresented", ctx)
				.catch((error) => {
					console.warn("[scene-frame] presented feedback failed:", error);
				}),
		);
	}
	await Promise.allSettled(pending);
}

/**
 * Dispatch presented-frame feedback for a frame that actually reached the
 * canvas. Providers that adapt on the shown result submit their passes here;
 * Direct registers no handler. Never blocks the render path.
 */
export function dispatchFramePresented(
	prepared: object,
	presented: boolean,
	runProgramPasses?: (
		submission: ProgramPassSubmission,
	) => Promise<readonly FrameReadback[]>,
): void {
	void dispatchFramePresentedAsync(prepared, presented, runProgramPasses);
}

/** This frame's prepare/present submission identity, reused after present. */
interface PreparedFrameIdentity {
	readonly sourceTextureId: string;
	readonly sourceWidth: number;
	readonly sourceHeight: number;
	readonly auxTextureId?: string;
	/**
	 * Textures the prepare stage materialized for this occurrence. They must
	 * stay registered for the render submission, which may sample the same
	 * rear/aux ids after the provider solved on them.
	 */
	readonly textures: readonly TextureUploadDescriptor[];
}

/**
 * The Rust source texture request for one metadata entry. The prepare stage
 * materializes it through the SAME materializer instance the render frame
 * uses, so the sample decoded once is uploaded once under one id.
 */
function prepareSourceTextureRequest(
	entry: SceneFrameMetadataEntry,
): SceneTextureRequest {
	const raw = entry.raw as JsonRecord;
	return {
		id: sourceTextureId(entry),
		kind: entry.type === "image" ? "image" : "video",
		occurrenceId: entry.occurrenceId,
		...(typeof raw.mediaId === "string" ? { mediaId: raw.mediaId } : {}),
		...(entry.sourceTime === undefined ? {} : { sourceTime: entry.sourceTime }),
		...(entry.localTime === undefined ? {} : { localTime: entry.localTime }),
		width: 0,
		height: 0,
	};
}

/** Host descriptor for a texture the provider resolved during prepare. */
function prepareTextureDescriptor(
	{ id, frame }: PrepareTextureRegistration,
	restoreSourceGamma22 = false,
): TextureUploadDescriptor {
	switch (frame.kind) {
		case "native-texture":
			return {
				kind: "native-texture",
				id,
				textureId: frame.textureId,
				sourceTimestampSeconds: frame.timestamp,
				width: frame.width,
				height: frame.height,
			};
		case "video-frame":
			return {
				kind: "video-frame",
				id,
				source: frame.source,
				width: frame.width,
				height: frame.height,
				...(restoreSourceGamma22 ? { restoreSourceGamma22 } : {}),
			};
		case "external":
			return {
				kind: "external",
				id,
				source: frame.source,
				width: frame.width,
				height: frame.height,
			};
	}
}

async function prepareMotionGaugeContributions({
	metadata,
	contributions,
	mediaById,
	decodedSamples,
	options,
}: {
	metadata: SceneFrameMetadata;
	contributions: JsonRecord;
	mediaById: ReadonlyMap<string, MediaAsset>;
	decodedSamples: ReadonlyMap<string, DecodedSample>;
	options: PrepareHostSceneFrameOptions;
}): Promise<MotionGaugeStatuses> {
	const gauges = metadata.entries.filter((entry) => {
		if (entry.type !== "gauge") return false;
		const { gaugeId } = entry.raw as GaugeElement;
		return gaugeId === "motion-attitude" || gaugeId === "motion-relative";
	});
	const statuses: Record<string, MotionGaugeStatuses[string]> =
		Object.create(null);
	if (gauges.length === 0) return statuses;
	const byOccurrence = new Map(
		metadata.entries.map((entry) => [entry.occurrenceId, entry]),
	);
	await Promise.all(
		gauges.map(async (gauge) => {
			const raw = gauge.raw as GaugeElement;
			const anchor = gauge.motionSourceOccurrenceId
				? byOccurrence.get(gauge.motionSourceOccurrenceId)
				: undefined;
			const asset =
				anchor && mediaById.get((anchor.raw as VideoElement).mediaId);
			const observe = (status: MotionGaugeStatuses[string]) => {
				// Nested gauges render, but only root scene elements have a property editor.
				if (
					occurrenceKey("", gauge.trackId, gauge.elementId) ===
					gauge.occurrenceId
				)
					statuses[gauge.elementId] = status;
			};
			let motion = null;
			if (options.canvas2d) {
				observe({ reason: "service-unavailable" });
			} else if (!anchor || anchor.sourceTime === undefined) {
				observe({ reason: "out-of-range" });
			} else if (!asset || !hasMotionAttitudeData(asset)) {
				observe({ reason: "no-data" });
			} else {
				const pts = decodedSamples.get(anchor.occurrenceId)?.timestamp;
				const sourceTimeUs = Math.round(
					(pts !== undefined && Number.isFinite(pts)
						? pts
						: anchor.sourceTime / TICKS_PER_SECOND) * 1_000_000,
				);
				motion = await resolveMotionGauge({
					mediaAsset: asset,
					params: sampledVideoParams(anchor, options.panoramaPreviewOverrides),
					sourceTimeUs,
					props: raw.props,
					relative: raw.gaugeId === "motion-relative",
					strict: options.strictMotionGauges === true,
					sampler: options.motionGaugePoseSampler,
					observe,
				});
			}
			// Explicit null is an unavailable sample for this frame. An absent
			// contribution lets the native host detect the missing pose provider.
			const target =
				(contributions[gauge.occurrenceId] as JsonRecord | undefined) ?? {};
			mergeContribution(target, { motion }, gauge.occurrenceId);
			contributions[gauge.occurrenceId] = target;
		}),
	);
	return statuses;
}

async function buildContributions({
	metadata,
	request,
	mediaById,
	options,
	providerResources,
	decodedSamples,
	frameIndex,
	materializers,
	preparedFrames,
	scope,
	previewCapture,
}: {
	metadata: SceneFrameMetadata;
	request: SceneFrameRequest;
	mediaById: ReadonlyMap<string, MediaAsset>;
	options: PrepareHostSceneFrameOptions;
	providerResources: Map<string, TextureUploadDescriptor>;
	decodedSamples: ReadonlyMap<string, DecodedSample>;
	frameIndex: number;
	materializers: SceneTextureMaterializers;
	preparedFrames: Map<string, PreparedFrameIdentity>;
	/** Compositor surface scope for every provider-visible identity. */
	scope: string;
	previewCapture?: {
		readonly key: string;
		readonly id?: number;
		readonly generation: number;
	};
}): Promise<JsonRecord> {
	const contributions: JsonRecord = {};
	for (const [key, value] of Object.entries(request.contributions ?? {})) {
		if (typeof value !== "object" || value === null) {
			throw new Error(`Contribution ${key} must be an object`);
		}
		contributions[key] = { ...(value as JsonRecord) };
	}
	for (const entry of metadata.entries) {
		const raw = entry.raw as JsonRecord;
		const mediaId = typeof raw.mediaId === "string" ? raw.mediaId : undefined;
		const asset = mediaId ? mediaById.get(mediaId) : undefined;
		const builtin: JsonRecord = {};
		const intrinsicSize = await intrinsicSizeContribution(entry);
		if (intrinsicSize) builtin.intrinsicSize = intrinsicSize;
		const builtinAux = await builtinAuxTextureDescriptors({
			entry,
			providerResources,
		});
		if (builtinAux.length > 0) builtin.auxTextures = builtinAux;
		const entryContribution: JsonRecord = { ...builtin };
		if (entry.type === "video" && asset) {
			const restoreSourceGamma22 = usesX5SourceGamma22(asset);
			const contribution = contributionContext({
				entry,
				mediaAsset: asset,
				overrides: options.panoramaPreviewOverrides,
				panoramaSphereRequested:
					options.panoramaSphere?.elementId === entry.elementId &&
					options.panoramaSphere.trackId === entry.trackId &&
					options.panoramaSphere.mediaId === asset.id &&
					decodedSamples.has(entry.occurrenceId),
				panoramaOutputTapRequested: options.panoramaOutputTapRequested,
				outputWidth: request.width,
				outputHeight: request.height,
				surfaceId: scope,
				previewSessionId: options.previewSessionId,
				sourceOwner: decoderOwner(options),
			});
			// The independent Web cover has no Worker detector interop. Override
			// only this thumbnail, leaving the authored mode and live sessions intact.
			const panoramaRenderTypeOverride = projectCoverStitchOverride(
				options.independentWebCover,
				contribution.params["panorama.stitchMode"],
			);
			const context = panoramaRenderTypeOverride
				? { ...contribution, panoramaRenderTypeOverride }
				: contribution;
			// Shared async preparation runs before any pass resolution. Direct
			// registers no handler; a provider that needs readbacks or a CPU
			// solve does its work here so `buildRenderFrame` stays data-only.
			const sample = decodedSamples.get(entry.occurrenceId);
			const sampleSeconds =
				sample && Number.isFinite(sample.timestamp)
					? sample.timestamp
					: undefined;
			const sourceId = sourceTextureId(entry);
			// Provider-visible identity is surface-scoped: the same occurrence
			// prepared by preview, cover or export owns a distinct source texture
			// name, so no surface can overwrite another's store entry or route
			// another surface's passes/readbacks into its own state.
			const scopedSourceId = `${scope}${sourceId}`;
			// A prepare submission runs against THIS frame's pixels. Materialize
			// the current decoded sample before the provider can submit capture
			// passes and register the provider's rear sample through the same
			// path; the closure below hands both to the host compositor.
			const prepareTextures: TextureUploadDescriptor[] = [];
			const prepareTextureIds = new Set<string>();
			let prepareSourceWidth = sample?.width ?? 0;
			let prepareSourceHeight = sample?.height ?? 0;
			if (options.runProgramPasses) {
				const sourceDescriptor =
					(await materializers.source(prepareSourceTextureRequest(entry))) ??
					transparentPlaceholderDescriptor(sourceId);
				prepareSourceWidth = sourceDescriptor.width;
				prepareSourceHeight = sourceDescriptor.height;
				prepareTextures.push(sourceDescriptor);
				prepareTextureIds.add(sourceDescriptor.id);
				// The render pass list reuses this exact descriptor: one decoded
				// sample, one upload, no second materialization of the occurrence.
				providerResources.set(sourceDescriptor.id, sourceDescriptor);
			}
			const prepareSourcePtsUs =
				sampleSeconds === undefined ? 0 : Math.round(sampleSeconds * 1_000_000);
			let deferredRollbackPromise: Promise<void> | null = null;
			const onDeferredPrepareFailed = (): Promise<void> => {
				if (deferredRollbackPromise) return deferredRollbackPromise;
				options.resources.previewCaptures.cancel();
				const rollback = injectionDispatcher
					.dispatchAsync("render.framePresented", {
						instanceKey: entry.occurrenceId,
						surfaceId: scope,
						sourceTextureId: scopedSourceId,
						mediaAsset: {},
						params: {},
						frameIndex,
						sourcePtsUs: prepareSourcePtsUs,
						presented: false,
						preparationFailed: true,
					})
					.then(
						() => undefined,
						(error) => {
							console.warn(
								"[scene-frame] deferred prepare rollback failed:",
								error,
							);
						},
					);
				deferredRollbackPromise = rollback;
				return rollback;
			};
			await injectionDispatcher.dispatchAsync("render.prepareFrame", {
				panoramaInspection: options.panoramaPreviewOverrides?.get(
					entry.elementId,
				)?.inspection,
				sourceFrame: sample?.kind === "placeholder" ? null : (sample ?? null),
				...(sample?.kind === "video-frame" && sample.source
					? { sourceVideoFrame: sample.source as VideoFrame }
					: {}),
				instanceKey: entry.occurrenceId,
				previewSessionId: options.previewSessionId,
				sourceInstanceKey: sourceInstanceKey(
					decoderOwner(options),
					entry.occurrenceId,
				),
				surfaceId: scope,
				mediaAsset: asset as unknown as Record<string, unknown>,
				params: context.params,
				...(context.panoramaRenderTypeOverride
					? { panoramaRenderTypeOverride: context.panoramaRenderTypeOverride }
					: {}),
				localTime:
					sampleSeconds === undefined
						? (entry.sourceTime ?? entry.localTime ?? 0)
						: roundMediaTime({ time: sampleSeconds * TICKS_PER_SECOND }),
				elementLocalTime: entry.localTime ?? 0,
				sourcePtsUs:
					sampleSeconds === undefined
						? 0
						: Math.round(sampleSeconds * 1_000_000),
				sourceTextureId: scopedSourceId,
				sourceWidth: prepareSourceWidth,
				sourceHeight: prepareSourceHeight,
				outputWidth: request.width,
				outputHeight: request.height,
				frameIndex,
				...(options.resources.isNativeGpu ? { nativeGpu: true } : {}),
				animations: context.animations,
				resolveParam: context.resolveParam,
				resolveDiscreteParam: context.resolveDiscreteParam,
				...(previewCapture && options.runProgramPasses
					? {
							previewCapture: {
								captureId: previewCapture.id,
								...(sample?.kind === "native-texture" &&
								sampleSeconds !== undefined
									? {
											scheduleNativePair: (
												run: Parameters<
													NonNullable<
														NonNullable<
															RenderPrepareContext["previewCapture"]
														>["scheduleNativePair"]
													>
												>[0],
												orderedPlayback?: boolean,
											) => {
												const id = nextFrameSubmissionIndex++;
												options.resources.previewCaptures.schedule(
													id,
													previewCapture.key,
													async (signal) => {
														const pair =
															await getRendererVideoCache().getNextNativePreviewPair?.(
																asset.id,
																sourceInstanceKey(
																	decoderOwner(options),
																	entry.occurrenceId,
																),
																Math.round(sampleSeconds * 1_000_000),
																orderedPlayback ? signal : undefined,
															);
														if (
															signal.aborted ||
															pair?.front.kind !== "native-texture" ||
															pair.rear.kind !== "native-texture"
														)
															return;
														const rearId = `capture-rear:${sourceId}`;
														const scoped = scopeTextureIds(
															[
																prepareTextureDescriptor({
																	id: sourceId,
																	frame: pair.front,
																}),
																prepareTextureDescriptor({
																	id: rearId,
																	frame: pair.rear,
																}),
															],
															`${scope}capture-ahead:`,
														);
														const submit: NonNullable<
															RenderPrepareContext["submitPreparePasses"]
														> = async (passes) => {
															signal.throwIfAborted();
															for (const pass of passes) {
																if (typeof pass.namespace === "string")
																	options.resources.trackProgramNamespace(
																		pass.namespace,
																	);
															}
															const result = await options.runProgramPasses?.(
																{
																	instanceKey: entry.occurrenceId,
																	frameIndex: id,
																	sourceTextureId: scoped.rewriteId(sourceId),
																	sourceWidth: pair.front.width,
																	sourceHeight: pair.front.height,
																	auxTextureId: scoped.rewriteId(rearId),
																	passes: scoped
																		.rewritePasses(
																			bindFrameAuxPasses(
																				passes,
																				rearId,
																				entry.occurrenceId,
																			),
																		)
																		.map((pass) =>
																			scopePassIdentity(pass, scope),
																		),
																},
																scoped.textures,
																{
																	deferToNextPresent: true,
																	shouldDiscard: () =>
																		options.resources.previewCaptures.isDiscarded(
																			id,
																		),
																	onDeferredExecutionFailed:
																		onDeferredPrepareFailed,
																},
															);
															return stripScopedReadbacks(result ?? [], scope);
														};
														await run({
															id,
															signal,
															submit,
															front: pair.front,
															rear: pair.rear,
															rearTextureId: scoped.rewriteId(rearId),
														});
													},
													previewCapture.generation,
												);
											},
										}
									: {}),
								schedule: (source, aux, run) => {
									if (
										source.kind !== "video-frame" ||
										aux.frame.kind !== "video-frame"
									)
										return;
									const front = source.source.clone();
									let rear: VideoFrame;
									try {
										rear = aux.frame.source.clone();
									} catch {
										front.close();
										return;
									}
									const id = nextFrameSubmissionIndex++;
									const releaseFrames = () => {
										front.close();
										rear.close();
									};
									const prepared: VideoFrameTextureDescriptor[] = [
										{
											kind: "video-frame",
											id: sourceId,
											source: front,
											width: source.width,
											height: source.height,
											...(restoreSourceGamma22 ? { restoreSourceGamma22 } : {}),
											preparedFor: {
												id: scopedSourceId,
												source: source.source,
											},
										},
										{
											kind: "video-frame",
											id: aux.id,
											source: rear,
											width: aux.frame.width,
											height: aux.frame.height,
											...(restoreSourceGamma22 ? { restoreSourceGamma22 } : {}),
											preparedFor: {
												id: scope + aux.id,
												source: aux.frame.source,
											},
										},
									];
									const scheduled = options.resources.previewCaptures.schedule(
										id,
										previewCapture.key,
										async (signal) => {
											try {
												const scoped = scopeTextureIds(
													prepared,
													`${scope}capture-ahead:`,
												);
												// Adopt this frame's uploads before the successor overwrites
												// the staging ids. A tail read only needs the same textures.
												const captureTextures = [
													...scopeTextureIds(prepareTextures, scope).textures,
													...scoped.textures,
												];
												await run({
													id,
													signal,
													submit: async (passes) => {
														signal.throwIfAborted();
														for (const pass of passes) {
															if (typeof pass.namespace === "string")
																options.resources.trackProgramNamespace(
																	pass.namespace,
																);
														}
														const result = await options.runProgramPasses?.(
															{
																instanceKey: entry.occurrenceId,
																frameIndex: id,
																sourceTextureId: scoped.rewriteId(sourceId),
																sourceWidth: source.width,
																sourceHeight: source.height,
																auxTextureId: scoped.rewriteId(aux.id),
																passes: scoped
																	.rewritePasses(
																		bindFrameAuxPasses(
																			passes,
																			aux.id,
																			entry.occurrenceId,
																		),
																	)
																	.map((pass) =>
																		scopePassIdentity(pass, scope),
																	),
															},
															captureTextures,
														);
														return stripScopedReadbacks(result ?? [], scope);
													},
												});
											} finally {
												releaseFrames();
											}
										},
										previewCapture.generation,
									);
									if (!scheduled) releaseFrames();
								},
							},
						}
					: {}),
				...(options.runProgramPasses
					? {
							registerPrepareTexture: (texture: PrepareTextureRegistration) => {
								const descriptor = prepareTextureDescriptor(
									texture,
									restoreSourceGamma22,
								);
								if (prepareTextureIds.has(descriptor.id)) return;
								prepareTextureIds.add(descriptor.id);
								prepareTextures.push(descriptor);
							},
							submitPreparePasses: async (
								passes: ProgramPassSubmission["passes"],
								nativeGpuStep: ProgramPassSubmission["nativeGpuStep"],
							) => {
								const runner = options.runProgramPasses;
								if (!runner) return [];
								const aux = prepareTextures.find(
									(texture) => texture.id !== sourceId,
								)?.id;
								const boundPasses = bindFrameAuxPasses(
									passes,
									aux,
									entry.occurrenceId,
								);
								for (const pass of boundPasses) {
									const namespace = pass.namespace;
									if (typeof namespace === "string") {
										options.resources.trackProgramNamespace(namespace);
									}
								}
								// The prepare submission touches the same surface
								// namespace as the render frame it precedes: textures,
								// aux references, pass resource namespaces, readback ids
								// and the source identity all carry this surface's
								// scope, never the shared occurrence key.
								const scoped = scopeTextureIds(prepareTextures, scope);
								const submitted = await runner(
									{
										instanceKey: entry.occurrenceId,
										frameIndex,
										sourceTextureId: scopedSourceId,
										sourceWidth: prepareSourceWidth,
										sourceHeight: prepareSourceHeight,
										...(aux ? { auxTextureId: scoped.rewriteId(aux) } : {}),
										passes: scoped
											.rewritePasses(boundPasses)
											.map((pass) => scopePassIdentity(pass, scope)),
										...(nativeGpuStep
											? {
													nativeGpuStep: scopePassIdentity(
														nativeGpuStep,
														scope,
													),
												}
											: {}),
									},
									[...scoped.textures],
									{
										deferToNextPresent: true,
										onDeferredExecutionFailed: onDeferredPrepareFailed,
									},
								);
								return stripScopedReadbacks(submitted, scope);
							},
						}
					: {}),
			});
			const preparedAuxTextureId = prepareTextures.find(
				(texture) => texture.id !== sourceId,
			)?.id;
			preparedFrames.set(entry.occurrenceId, {
				sourceTextureId: sourceId,
				sourceWidth: prepareSourceWidth,
				sourceHeight: prepareSourceHeight,
				...(preparedAuxTextureId ? { auxTextureId: preparedAuxTextureId } : {}),
				textures: [...prepareTextures],
			});
			const outputs: JsonRecord[] = [
				...injectionDispatcher
					.dispatch("render.frame", context)
					.map((output) => output as JsonRecord),
				...(options.frameContributions ?? []).map(
					(contribute) => contribute(context) as JsonRecord,
				),
			];
			for (const output of outputs) {
				if (typeof output !== "object" || output === null) {
					throw new Error(
						`Provider contribution for ${entry.occurrenceId} is not an object`,
					);
				}
				mergeContribution(
					entryContribution,
					materializeProviderOutput({
						entry,
						output,
						sample: decodedSamples.get(entry.occurrenceId),
						providerResources,
						asset,
						exact: options.exact === true,
						panoramaOutputTapRequested: options.panoramaOutputTapRequested,
						scope,
						sourceOwner: decoderOwner(options),
					}),
					entry.occurrenceId,
				);
			}
		}
		const providerGroups = Array.isArray(entryContribution.effectPassGroups)
			? (entryContribution.effectPassGroups as unknown[][])
			: [];
		const providerAux = await effectAuxTextures({
			groups: providerGroups,
			entry,
			providerResources,
		});
		if (providerAux.length > 0) {
			entryContribution.auxTextures = [
				...(Array.isArray(entryContribution.auxTextures)
					? entryContribution.auxTextures
					: []),
				...providerAux,
			];
		}
		if (Object.keys(entryContribution).length === 0) continue;
		const target =
			(contributions[entry.occurrenceId] as JsonRecord | undefined) ?? {};
		mergeContribution(target, entryContribution, entry.occurrenceId);
		contributions[entry.occurrenceId] = target;
	}
	const transitions = transitionContributions(metadata, request);
	for (const [key, value] of Object.entries(transitions)) {
		const existing = contributions[key];
		if (existing !== undefined && !deepEqual(existing, value)) {
			throw new Error(`Conflicting transition provider contribution '${key}'`);
		}
		contributions[key] = value;
	}
	return contributions;
}

/* ------------------------------------------------------------------ */
/* Texture resources                                                    */
/* ------------------------------------------------------------------ */

function collectMatteIds(payload: JsonRecord, into: Set<string>): void {
	const tracks =
		typeof payload.tracks === "object" && payload.tracks !== null
			? (payload.tracks as JsonRecord)
			: undefined;
	if (!tracks) return;
	const trackValues: unknown[] = [];
	if (tracks.main) trackValues.push(tracks.main);
	for (const section of ["overlay", "audio"]) {
		const values = tracks[section];
		if (Array.isArray(values)) trackValues.push(...values);
	}
	for (const candidate of trackValues) {
		if (typeof candidate !== "object" || candidate === null) continue;
		const track = candidate as JsonRecord;
		const elements = Array.isArray(track.elements) ? track.elements : [];
		for (const elementCandidate of elements) {
			if (typeof elementCandidate !== "object" || elementCandidate === null) {
				continue;
			}
			const element = elementCandidate as JsonRecord;
			const masks = Array.isArray(element.masks) ? element.masks : [];
			for (const maskCandidate of masks) {
				if (typeof maskCandidate !== "object" || maskCandidate === null) {
					continue;
				}
				const mask = maskCandidate as JsonRecord;
				if (mask.type !== "pixelmask") continue;
				const params =
					typeof mask.params === "object" && mask.params !== null
						? (mask.params as JsonRecord)
						: undefined;
				const matteId = params?.matteId;
				if (typeof matteId === "string" && matteId.length > 0) {
					into.add(matteId);
				}
			}
			if (
				element.type === "template-clip" &&
				typeof element.templateScene === "object" &&
				element.templateScene !== null
			) {
				collectMatteIds(element.templateScene as JsonRecord, into);
			}
		}
	}
}

async function preparePixelMasks({
	payload,
	projectId,
}: {
	payload: unknown;
	projectId?: string;
}): Promise<void> {
	const ids = new Set<string>();
	collectMatteIds(unwrapScenePayload(payload), ids);
	if (ids.size === 0) return;
	if (!projectId) {
		throw new Error(
			`Pixel mask resources ${[...ids].join(", ")} require a project id`,
		);
	}
	await Promise.all(
		[...ids].map(async (matteId) => {
			const asset = await loadPixelMaskAsset({ projectId, matteId });
			if (!asset) {
				throw new Error(`Pixel mask resource is missing: ${matteId}`);
			}
		}),
	);
}

function expandR8ToRgba(asset: { data: Uint8Array }): Uint8Array {
	const rgba = new Uint8Array(asset.data.byteLength * 4);
	for (let index = 0; index < asset.data.byteLength; index += 1) {
		const alpha = asset.data[index] ?? 0;
		const offset = index * 4;
		rgba[offset] = 255;
		rgba[offset + 1] = 255;
		rgba[offset + 2] = 255;
		rgba[offset + 3] = alpha;
	}
	return rgba;
}

/** Matte R8→RGBA expansion is a per-pixel JS loop; mattes are immutable per asset. */
const matteRgbaCache = new WeakMap<Uint8Array, Uint8Array>();

function expandR8ToRgbaCached(asset: { data: Uint8Array }): Uint8Array {
	let rgba = matteRgbaCache.get(asset.data);
	if (!rgba) {
		rgba = expandR8ToRgba(asset);
		matteRgbaCache.set(asset.data, rgba);
	}
	return rgba;
}

async function gaugeParamsFor({
	texture,
	tracks,
	exact,
}: {
	texture: SceneTextureRequest;
	tracks: SceneTracks;
	exact: boolean;
}): Promise<GaugeNodeParams> {
	const params = texture.params ?? {};
	const gaugeId = String(params.gaugeId ?? "");
	if (!gaugeId) {
		throw new Error(`Gauge texture ${texture.id} has no gaugeId`);
	}
	const elementId = String(params.id ?? texture.occurrenceId);
	const startTime = Number(params.startTime ?? 0);
	const sourceElementId =
		typeof params.sourceElementId === "string"
			? params.sourceElementId
			: undefined;
	const visibleTracks = [tracks.main, ...tracks.overlay];
	const anchor =
		(sourceElementId !== undefined
			? findExplicitAnchorVideo({
					tracks: visibleTracks,
					sourceElementId,
				})
			: undefined) ??
		findCoveringAnchorVideo({ tracks: visibleTracks, startTime });
	const movementContext = {
		movements: anchor?.movements,
		animations: anchor?.animations,
		params: anchor?.params ?? {},
	};
	const viewChannels = buildViewChannels(movementContext);
	const sourceMediaId =
		typeof params.mediaId === "string" ? params.mediaId : anchor?.mediaId;
	let baseChannels = viewChannels;
	if (sourceMediaId) {
		let snapshot = peekGaugeChannels({ assetId: sourceMediaId });
		if (snapshot === null) {
			const load = ensureGaugeChannels({ assetId: sourceMediaId }).catch(
				(error) => {
					console.warn(
						"gauge A-source channels unavailable",
						sourceMediaId,
						error,
					);
					return [];
				},
			);
			if (exact) snapshot = await load;
		}
		if (snapshot?.length) {
			const byId = new Map(
				viewChannels.map((channel) => [channel.id, channel]),
			);
			for (const channel of snapshot) byId.set(channel.id, channel);
			baseChannels = [...byId.values()];
		}
	}
	const bindings =
		typeof params.bindings === "object" && params.bindings !== null
			? (params.bindings as never)
			: ({} as never);
	return {
		elementId,
		gaugeId,
		bindings,
		props:
			typeof params.props === "object" && params.props !== null
				? (params.props as never)
				: undefined,
		unitSystem: params.unitSystem === "imperial" ? "imperial" : "metric",
		channels: baseChannels,
		movementContext,
		sourceTiming: anchor
			? {
					startTime: anchor.startTime,
					trimStart: anchor.trimStart,
					retime: anchor.retime,
				}
			: null,
		sourceMediaId,
		duration: Number(params.duration ?? 0),
		timeOffset: startTime,
		trimStart: Number(params.trimStart ?? 0),
		trimEnd: Number(params.trimEnd ?? 0),
		transform: {
			x: 0,
			y: 0,
			scaleX: 1,
			scaleY: 1,
			rotation: 0,
		} as never,
		opacity: 1,
	} satisfies GaugeNodeParams;
}

async function materializeGauge(
	texture: SceneTextureRequest,
	tracks: SceneTracks,
	resources: HostSceneResources,
	exact: boolean,
): Promise<Extract<TextureUploadDescriptor, { kind: "external" }>> {
	const gaugeParams = await gaugeParamsFor({ texture, tracks, exact });
	const definition = getGaugeDefinition({ gaugeId: gaugeParams.gaugeId });
	if (!definition) {
		throw new Error(
			`Gauge definition is not registered: ${gaugeParams.gaugeId} (${texture.occurrenceId})`,
		);
	}
	const localTicks = texture.localTime ?? 0;
	const values = sampleGaugeInputs({
		params: gaugeParams,
		timelineTicks: gaugeParams.timeOffset + localTicks,
		localTicks,
	});
	const states = computeGaugeStates({
		gaugeId: gaugeParams.gaugeId,
		values,
		previous: resources.gaugePreviousStates.get(texture.occurrenceId),
		unitSystem: gaugeParams.unitSystem,
	});
	resources.gaugePreviousStates.set(texture.occurrenceId, states);
	const rasterized = rasterizeGaugeBitmap({
		instanceKey: `${resources.namespace}${texture.occurrenceId}`,
		gaugeId: gaugeParams.gaugeId,
		states,
	});
	if (!rasterized) {
		throw new Error(
			`Gauge resource could not be rasterized: ${texture.occurrenceId}`,
		);
	}
	return {
		kind: "external",
		id: texture.id,
		source: rasterized.canvas as unknown as CanvasImageSource,
		width: definition.size.width,
		height: definition.size.height,
		contentHash: rasterized.contentKey,
	};
}

function videoTexture({
	texture,
	sample,
	restoreSourceGamma22,
}: {
	texture: SceneTextureRequest;
	sample?: DecodedSample;
	restoreSourceGamma22: boolean;
}): SourceTextureDescriptor | null {
	if (!sample) {
		// Not decoded yet this frame (cold pipeline entry during playback):
		// skip this texture registration; the compositor renders the clip
		// without its video layer and the next RAF pass retries. Only the
		// exact path (paused/export/cover) reports failures as errors.
		return null;
	}
	return sampleTextureDescriptor(texture.id, sample, restoreSourceGamma22);
}

type Canvas2dSceneSurface = {
	readonly width: number;
	readonly height: number;
	readonly canvas: OffscreenCanvas | HTMLCanvasElement;
	readonly compositor: Canvas2dPreviewCompositor;
};

let nextHostSceneNamespace = 0;

/** Resources belong to a renderer/Session, never to the module or another project. */
export class HostSceneResources {
	readonly previewCaptures = new PreviewCaptureQueue();
	readonly namespace = `__scene:${++nextHostSceneNamespace}:`;
	/** Attachment identity for telemetry only; never scopes GPU or decoder state. */
	previewSessionId: string | undefined;
	/**
	 * Decoder owner this surface uses when it seeks the decoder to a tick of
	 * its own choosing (an exact preparation: cover, snapshot, export). Non-exact
	 * preparations read the timeline's current tick and share the timeline-owned
	 * session instead — see `decoderOwner`. The owner defaults to this surface's
	 * namespace, so no capture surface can move another surface's decoder.
	 */
	readonly sourceOwner: string;
	readonly gaugePreviousStates = new Map<string, readonly PartState[]>();
	readonly canvas2dSurfaces = new Map<string, Canvas2dSceneSurface>();
	/** Nested-scene occurrences whose GPU cache namespace this host created. */
	private readonly nestedNamespaces = new Set<string>();
	/** Live prepared frames, drained on dispose only as a final fallback. */
	private readonly preparedFrames = new Set<() => void>();
	/** Provider program namespaces this surface scoped its passes into. */
	private readonly programNamespaces = new Set<string>();
	private readonly reportedDiagnostics = new Set<string>();
	private projectId: string | undefined;
	private disposed = false;
	/** Provider teardown enqueued by `dispose`; settles after GPU cleanup. */
	private teardown: Promise<void> | null = null;

	private readonly videoCache?: RendererVideoCache;
	private readonly targetCompositor?: Pick<
		RendererCompositor,
		| "nativeGpu"
		| "renderIndependent"
		| "renderIndependentBitmap"
		| "releaseIndependentNamespace"
		| "releaseProgramResources"
	>;

	constructor({
		sourceOwner,
		videoCache,
		compositor,
	}: {
		sourceOwner?: string;
		videoCache?: RendererVideoCache;
		compositor?: Pick<
			RendererCompositor,
			| "nativeGpu"
			| "renderIndependent"
			| "renderIndependentBitmap"
			| "releaseIndependentNamespace"
			| "releaseProgramResources"
		>;
	} = {}) {
		this.sourceOwner = sourceOwner ?? this.namespace;
		this.videoCache = videoCache;
		this.targetCompositor = compositor;
		// Provider resets name their own namespace; the host needs this
		// surface's prefix to clear that provider's per-surface resources.
		if (!this.targetCompositor) {
			compositorHost.registerSurfaceScope(this.namespace);
		}
	}

	get isNativeGpu(): boolean {
		return this.targetCompositor
			? this.targetCompositor.nativeGpu === true
			: compositorHost.nativeGpu;
	}

	async renderIndependentScene(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
		options: { namespace: string; width: number; height: number },
	): Promise<CanvasImageSource | null> {
		if (!this.targetCompositor) {
			return (
				(await compositorHost.renderIndependentBitmap(
					frame,
					textures,
					options,
				)) ?? (await compositorHost.renderIndependent(frame, textures))
			);
		}
		const bitmap = await this.targetCompositor.renderIndependentBitmap?.(
			frame,
			textures,
			options,
		);
		if (bitmap) return bitmap;
		const result = await this.targetCompositor.renderIndependent?.(
			frame,
			textures,
		);
		if (!result) return null;
		if (!(result instanceof Uint8Array)) return result;
		const canvas = new OffscreenCanvas(frame.width, frame.height);
		const context = canvas.getContext("2d");
		if (!context) return null;
		const rgba =
			result.buffer instanceof ArrayBuffer
				? new Uint8ClampedArray(
						result.buffer,
						result.byteOffset,
						result.byteLength,
					)
				: new Uint8ClampedArray(result);
		context.putImageData(new ImageData(rgba, frame.width, frame.height), 0, 0);
		return canvas;
	}

	private releaseScopedIndependentNamespace(namespace: string): void {
		if (this.targetCompositor) {
			this.targetCompositor.releaseIndependentNamespace?.(namespace);
			return;
		}
		compositorHost.releaseIndependentNamespace(namespace);
	}

	private releaseScopedProgramResources(namespace: string): Promise<void> {
		if (this.targetCompositor) {
			return Promise.resolve(
				this.targetCompositor.releaseProgramResources?.(
					`${this.namespace}${namespace}`,
				),
			);
		}
		return compositorHost.releaseSurfaceProgramResources(
			this.namespace,
			namespace,
		);
	}

	assertActive(): void {
		if (this.disposed) throw new Error("Scene resources have been disposed");
	}

	/**
	 * Remember a provider namespace this surface's passes created GPU state
	 * under. Disposal releases `${namespace}${providerNamespace}` exactly, so a
	 * one-shot capture surface cannot leak persistent provider resources or
	 * disturb the live preview's copy.
	 */
	trackProgramNamespace(namespace: string): void {
		if (namespace) this.programNamespaces.add(namespace);
	}

	reportDiagnostics(diagnostics: readonly SceneFrameDiagnostic[]): void {
		for (const diagnostic of diagnostics) {
			const key = JSON.stringify([
				diagnostic.code,
				diagnostic.occurrenceId,
				diagnostic.message,
			]);
			if (this.reportedDiagnostics.has(key)) continue;
			this.reportedDiagnostics.add(key);
			console.warn(`[preview] ${diagnostic.code}: ${diagnostic.message}`, {
				occurrenceId: diagnostic.occurrenceId,
			});
		}
	}

	beginFrame(
		projectId: string | undefined,
		occurrences: ReadonlySet<string>,
	): void {
		this.assertActive();
		if (this.projectId !== projectId) this.clear();
		this.projectId = projectId;
		for (const key of this.gaugePreviousStates.keys()) {
			if (occurrences.has(key)) continue;
			this.gaugePreviousStates.delete(key);
			releaseGaugeBitmapNamespace(`${this.namespace}${key}:`);
		}
		for (const [key, surface] of this.canvas2dSurfaces) {
			if (occurrences.has(key)) continue;
			surface.compositor.dispose();
			surface.canvas.width = surface.canvas.height = 0;
			this.canvas2dSurfaces.delete(key);
		}
		for (const key of this.nestedNamespaces) {
			if (occurrences.has(key)) continue;
			this.nestedNamespaces.delete(key);
			this.releaseScopedIndependentNamespace(`${this.namespace}${key}:`);
		}
	}

	/**
	 * Remember that `occurrenceId` owns an independent compositor namespace so
	 * its GPU cache can be pruned when the occurrence disappears. The returned
	 * snapshot pixels are independent of that namespace.
	 */
	trackNestedNamespace(occurrenceId: string): void {
		this.assertActive();
		this.nestedNamespaces.add(occurrenceId);
	}

	/**
	 * Register a prepared frame's release as the Session's final drain. The
	 * returned release is idempotent and untracks itself, so normal consumers
	 * are the primary owner and disposal only catches stragglers.
	 */
	trackPreparedFrame(release: () => void): () => void {
		let released = false;
		const tracked = () => {
			if (released) return;
			released = true;
			this.preparedFrames.delete(tracked);
			release();
		};
		this.preparedFrames.add(tracked);
		return tracked;
	}

	dispose(): void {
		if (this.disposed) return;
		// No new prepare can start from here on; `assertActive` rejects the
		// ones already racing this disposal and they drain their own snapshots.
		this.disposed = true;
		this.previewCaptures.cancel();
		const frames = [...this.preparedFrames];
		this.preparedFrames.clear();
		this.teardown = this.releaseSurface(frames);
	}

	/** Settles once provider teardown and GPU cleanup have run. */
	whenDisposed(): Promise<void> {
		return this.teardown ?? Promise.resolve();
	}

	/**
	 * Provider teardown MUST settle BEFORE this surface's GPU namespaces are
	 * deleted: a provider finalize still in flight writes into exactly those
	 * resources, and deleting them first both drops the bytes it owed and can
	 * resurrect state under a dead surface. `dispose` itself cannot await
	 * (callers dispose synchronously), so the drain is enqueued; GPU cleanup and
	 * the prepared-frame drain run in `finally` and every failure is contained,
	 * so a throwing provider can never leak the surface's GPU state.
	 */
	private async releaseSurface(frames: readonly (() => void)[]): Promise<void> {
		try {
			await this.previewCaptures.consume();
			await injectionDispatcher.dispatchAsync("render.surfaceDispose", {
				surfaceId: this.namespace,
			});
		} catch (error) {
			console.warn(
				`[scene-frame] surface dispose failed (${this.namespace}):`,
				error,
			);
		} finally {
			// Close the decoder sessions THIS surface owns (exact captures own
			// surface-scoped sessions; the timeline's occurrence sessions belong to
			// the timeline and are never released here). Awaited so the native
			// closes land before the GPU namespaces are deleted.
			if (this.sourceOwner !== TIMELINE_SOURCE_OWNER) {
				try {
					await (
						this.videoCache ?? getRendererVideoCache()
					).releaseSourceOwner?.(this.sourceOwner);
				} catch (error) {
					console.warn(
						`[scene-frame] surface decoder release failed (${this.namespace}):`,
						error,
					);
				}
			}
			// Provider state is gone; NOW the surface's GPU namespaces can die.
			if (!this.targetCompositor) {
				compositorHost.unregisterSurfaceScope(this.namespace);
			}
			try {
				await Promise.allSettled(this.clearAndCollectProgramCleanup());
			} catch (error) {
				console.warn(
					`[scene-frame] surface cleanup failed (${this.namespace}):`,
					error,
				);
			}
			// Final drain only: frames a consumer still holds are closed here so
			// Session teardown cannot leak nested snapshots. A project change
			// (beginFrame -> clear) intentionally leaves them owned by their
			// callers.
			for (const release of frames) {
				try {
					release();
				} catch (error) {
					console.warn(
						`[scene-frame] prepared frame release failed (${this.namespace}):`,
						error,
					);
				}
			}
		}
	}

	private clear(): void {
		void this.clearAndCollectProgramCleanup();
	}

	private clearAndCollectProgramCleanup(): Promise<void>[] {
		const pendingProgramCleanup: Promise<void>[] = [];
		for (const namespace of this.programNamespaces) {
			// Release only this surface's copy; a provider reset must not drop a
			// sibling surface's band atlas, and this path never invalidates the
			// shared preview frame cache.
			pendingProgramCleanup.push(
				this.releaseScopedProgramResources(namespace).catch((error) => {
					console.warn(
						`[scene-frame] surface program resource release failed (${namespace}):`,
						error,
					);
				}),
			);
		}
		this.programNamespaces.clear();
		for (const surface of this.canvas2dSurfaces.values()) {
			surface.compositor.dispose();
			surface.canvas.width = surface.canvas.height = 0;
		}
		this.canvas2dSurfaces.clear();
		for (const occurrenceId of this.nestedNamespaces) {
			this.releaseScopedIndependentNamespace(
				`${this.namespace}${occurrenceId}:`,
			);
		}
		this.nestedNamespaces.clear();
		this.reportedDiagnostics.clear();
		this.gaugePreviousStates.clear();
		releaseGaugeBitmapNamespace(this.namespace);
		this.releaseScopedIndependentNamespace(this.namespace);
		return pendingProgramCleanup;
	}
}

/**
 * Give the prepared frame immutable pixels. A compositor bitmap is already
 * private to this render; any shared surface (notably the reusable Canvas2D
 * nested-scene surface) is copied once at this boundary. Cached computation
 * sources and normal media/video frames never take this path.
 */
function ownFrameSnapshot(
	source: CanvasImageSource,
	width: number,
	height: number,
): {
	readonly source: CanvasImageSource;
	readonly release: () => void;
} {
	if (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) {
		let released = false;
		return {
			source,
			release: () => {
				if (released) return;
				released = true;
				source.close();
			},
		};
	}
	const canvas = createOffscreenCanvas({ width, height });
	const context = canvas.getContext("2d") as
		| CanvasRenderingContext2D
		| OffscreenCanvasRenderingContext2D
		| null;
	if (!context) {
		throw new Error("Frame snapshot boundary has no 2D context");
	}
	context.clearRect(0, 0, width, height);
	context.drawImage(source, 0, 0, width, height);
	let released = false;
	return {
		source: canvas,
		release: () => {
			if (released) return;
			released = true;
			canvas.width = 0;
			canvas.height = 0;
		},
	};
}

function canvas2dSceneSurface(
	texture: SceneTextureRequest,
	resources: HostSceneResources,
): Canvas2dSceneSurface {
	const width = textureWidth(texture.width, 1);
	const height = textureHeight(texture.height, 1);
	resources.assertActive();
	const key = texture.occurrenceId;
	const existing = resources.canvas2dSurfaces.get(key);
	if (existing?.width === width && existing.height === height) return existing;
	if (existing) {
		existing.compositor.dispose();
		existing.canvas.width = existing.canvas.height = 0;
	}
	const surface: Canvas2dSceneSurface = {
		width,
		height,
		canvas: createOffscreenCanvas({ width, height }),
		compositor: new Canvas2dPreviewCompositor(),
	};
	resources.canvas2dSurfaces.set(key, surface);
	return surface;
}

function addCanvas2dDiagnostic(
	diagnostics: SceneFrameDiagnostic[],
	code: string,
	message: string,
	occurrenceId: string,
): void {
	if (
		diagnostics.some(
			(diagnostic) =>
				diagnostic.code === code && diagnostic.occurrenceId === occurrenceId,
		)
	) {
		return;
	}
	diagnostics.push({ code, message, occurrenceId });
}

function renderCanvas2dScene({
	texture,
	nested,
	diagnostics,
	resources,
	own,
}: {
	texture: SceneTextureRequest;
	nested: PreparedSceneFrame;
	diagnostics: SceneFrameDiagnostic[];
	resources: HostSceneResources;
	own: OwnPreparedFrameResource;
}): Extract<TextureUploadDescriptor, { kind: "external" }> {
	const surface = canvas2dSceneSurface(texture, resources);
	const context = surface.canvas.getContext("2d") as
		| CanvasRenderingContext2D
		| OffscreenCanvasRenderingContext2D
		| null;
	if (!context) {
		throw new Error(
			`Canvas2D fallback has no context for ${texture.occurrenceId}`,
		);
	}
	const result = surface.compositor.render({
		frame: nested.frame,
		textures: nested.textures,
		context,
	});
	for (const diagnostic of result.diagnostics)
		diagnostics.push({ ...diagnostic, occurrenceId: texture.occurrenceId });
	if (!result.drew && nested.frame.items.length > 0) {
		addCanvas2dDiagnostic(
			diagnostics,
			"canvas2d-empty-scene",
			"Canvas2D fallback could not draw any nested scene layer",
			texture.occurrenceId,
		);
	}
	// The surface is reused for this occurrence's next frame; hand the caller
	// immutable pixels instead of a canvas that a later preparation repaints.
	const snapshot = ownFrameSnapshot(
		surface.canvas,
		surface.width,
		surface.height,
	);
	own(snapshot.release);
	return {
		kind: "external",
		id: texture.id,
		source: snapshot.source,
		width: surface.width,
		height: surface.height,
	};
}

function createSceneTextureMaterializers({
	mediaById,
	tracks,
	projectId,
	decodedSamples,
	providerResources,
	rasterizer,
	canvas2d,
	exact,
	diagnostics,
	resources,
}: {
	mediaById: Map<string, MediaAsset>;
	tracks: SceneTracks;
	projectId?: string;
	decodedSamples: ReadonlyMap<string, DecodedSample>;
	providerResources: Map<string, TextureUploadDescriptor>;
	rasterizer?: SceneTextureMaterializers["rasterizer"];
	canvas2d?: boolean;
	exact: boolean;
	diagnostics: SceneFrameDiagnostic[];
	resources: HostSceneResources;
}): SceneTextureMaterializers {
	const materializers: SceneTextureMaterializers = {
		source: async (texture) => {
			resources.assertActive();
			const provided = providerResources.get(texture.id);
			if (provided) {
				if (provided.kind === "lut3d") return null;
				if (provided.kind === "rendered") {
					throw new Error(
						`Provider resource ${texture.id} must not be a rendered texture`,
					);
				}
				return provided;
			}
			if (texture.kind === "gauge") {
				return materializeGauge(texture, tracks, resources, exact);
			}
			if (texture.kind === "sticker") {
				const stickerId = String(texture.params?.stickerId ?? "");
				if (!stickerId) {
					throw new Error(`Sticker texture ${texture.id} has no stickerId`);
				}
				const sticker = await loadStickerSource({ stickerId });
				return {
					kind: "external",
					id: texture.id,
					source: sticker.source,
					width: sticker.width,
					height: sticker.height,
				};
			}
			if (!texture.mediaId) {
				throw new Error(`Texture ${texture.id} has no mediaId`);
			}
			const asset = mediaById.get(texture.mediaId);
			if (!asset) {
				// A missing asset must not abort the frame. Previews routinely
				// reference unresolvable mediaIds (builtin templates ship
				// `asset-bg-placeholder`; user templates may reference deleted
				// assets) and the legacy synchronous renderer drew a gray
				// placeholder block for these. Keep the 1:1 descriptor contract
				// with a transparent placeholder and surface a deduplicated
				// diagnostic instead of throwing on every frame.
				addCanvas2dDiagnostic(
					diagnostics,
					"scene.media.missing",
					`Media asset not found: ${texture.mediaId}`,
					texture.occurrenceId,
				);
				return transparentPlaceholderDescriptor(texture.id);
			}
			if (texture.kind === "video" || asset.type === "video") {
				const descriptor = videoTexture({
					texture,
					sample: decodedSamples.get(texture.occurrenceId),
					restoreSourceGamma22: usesX5SourceGamma22(asset),
				});
				// Not decoded this frame: keep the 1:1 descriptor contract with a
				// transparent placeholder — the compositor renders the clip as an
				// invisible layer for this pass; no missing-texture error, no
				// frame abort. The next RAF pass replaces it with real pixels.
				if (descriptor === null) {
					return transparentPlaceholderDescriptor(texture.id);
				}
				return descriptor;
			}
			if (asset.type === "image") {
				if (!asset.url) {
					throw new Error(`Image asset has no display URL: ${asset.id}`);
				}
				const image = await loadImageSource(asset.url);
				return {
					kind: "external",
					id: texture.id,
					source: image.source,
					width: image.width,
					height: image.height,
					assetPath: asset.url,
				};
			}
			throw new Error(
				`Unsupported texture kind ${texture.kind} for ${asset.id}`,
			);
		},
		pixelMask: (texture): PixelMaskMaterial => {
			const matteId = String(texture.params?.matteId ?? "");
			if (!matteId) {
				throw new Error(`Pixel mask texture ${texture.id} has no matteId`);
			}
			if (!projectId) {
				throw new Error(
					`Pixel mask ${matteId} requires a project id to load its R8 asset`,
				);
			}
			// Preloaded in prepareHostSceneFrame, so this lookup is synchronous
			// and the adapter can route recipe.matteTextureId deterministically.
			const cached = getCachedPixelMaskAsset({ projectId, matteId });
			if (!cached) {
				throw new Error(`Pixel mask resource is missing: ${matteId}`);
			}
			return {
				id: texture.id,
				rgba: expandR8ToRgbaCached(cached),
				width: cached.width,
				height: cached.height,
				contentHash: `${matteId}:${cached.width}x${cached.height}`,
			};
		},
		scene: async (texture, nested: PreparedSceneFrame, own) => {
			// The adapter has already materialized the Rust-provided child
			// output with this SAME materializer. Never reevaluate child JSON.
			if (canvas2d) {
				return renderCanvas2dScene({
					texture,
					nested,
					diagnostics: diagnostics ?? [],
					resources,
					own,
				});
			}
			resources.assertActive();
			const nestedTextures = await materializeCubeLuts(
				nested.frame,
				nested.textures,
				projectId,
			);
			const rendered = await resources.renderIndependentScene(
				nested.frame,
				nestedTextures,
				{
					namespace: `${resources.namespace}${texture.occurrenceId}:`,
					width: texture.width,
					height: texture.height,
				},
			);
			if (!rendered) {
				throw new Error(`Nested scene texture unavailable: ${texture.id}`);
			}
			resources.trackNestedNamespace(texture.occurrenceId);
			const snapshot = ownFrameSnapshot(
				rendered,
				texture.width,
				texture.height,
			);
			own(snapshot.release);
			return {
				kind: "external",
				id: texture.id,
				source: snapshot.source,
				width: texture.width,
				height: texture.height,
			};
		},
		rasterizer,
	};
	return materializers;
}

/** Load only LUT resources sampled by Rust's resolved pass list. */
async function materializeCubeLuts(
	frame: FrameDescriptor,
	textures: readonly TextureUploadDescriptor[],
	projectId: string | undefined,
): Promise<TextureUploadDescriptor[]> {
	const references = new Set<string>();
	const collectPasses = (passes: readonly EffectPass[]) => {
		for (const pass of passes) {
			if (pass.lut3dAssetId !== undefined) references.add(pass.lut3dAssetId);
		}
	};
	const collectLayer = (layer: LayerDescriptor) => {
		for (const group of layer.effectPassGroups) collectPasses(group);
		collectPasses(layer.preTransformPasses ?? []);
		if (layer.globe) collectLayer({ ...layer.globe.source, type: "layer" });
	};
	for (const item of frame.items) {
		if (item.type === "transition") {
			collectLayer(item.layerA);
			collectLayer(item.layerB);
		} else if (item.type === "sceneEffect") {
			for (const group of item.effectPassGroups) collectPasses(group);
		} else collectLayer(item);
	}
	const result = textures.filter(
		(texture) => texture.kind !== "lut3d" || references.has(texture.id),
	);
	for (const reference of references) {
		const id = reference.startsWith("lut3d:") ? reference.slice(6) : "";
		if (!id.startsWith("lut-") || id.length <= 4) {
			throw new Error(
				`Cube LUT effect has no valid project asset ID: ${reference}`,
			);
		}
		if (!projectId) throw new Error(`Cube LUT ${id} requires a project id`);
		const asset = await loadLutAsset({ projectId, id });
		if (!asset) throw new Error(`Cube LUT asset not found: ${id}`);
		const descriptor: TextureUploadDescriptor = {
			kind: "lut3d",
			id: reference,
			data: asset.data,
			contentHash: asset.sha256,
		};
		const existing = result.findIndex((texture) => texture.id === reference);
		if (existing < 0) result.push(descriptor);
		else result[existing] = descriptor;
	}
	return result;
}

/**
 * Build a frame from the Rust scene-frame owner and materialize only host
 * resources (decoded video, images, stickers, gauge bitmaps, R8 mattes,
 * nested scene composites). All geometry, timing, effect-pass ownership and
 * provider specs come from Rust metadata for the same tick.
 */
export async function prepareHostSceneFrame(
	request: SceneFrameRequest,
	mediaAssets: readonly MediaAsset[],
	options: PrepareHostSceneFrameOptions,
): Promise<PreparedSceneFrame> {
	options = {
		...options,
		previewSessionId: options.resources.previewSessionId,
	};
	const media = mediaMapFor(mediaAssets, request.media);
	const frameRequest: SceneFrameRequest = { ...request, media };
	const { tracks, payload } = sceneTracksFromPayload(frameRequest.payload);
	const metadata = resolveSceneFrameMetadata(frameRequest);
	const captureKey =
		metadata.entries.length === 1 && metadata.entries[0].type === "video"
			? options.previewCaptureKey
			: undefined;
	const captureGeneration = options.resources.previewCaptures.generation;
	const captureId = await options.resources.previewCaptures.consume(captureKey);
	options.resources.beginFrame(
		options.projectId,
		new Set(metadata.entries.map((entry) => entry.occurrenceId)),
	);
	await options.prepareMetadata?.(metadata);
	await preparePixelMasks({ payload, projectId: options.projectId });
	const mediaById = new Map(mediaAssets.map((asset) => [asset.id, asset]));
	const decodedSamples = await acquireVideoSamples({
		metadata,
		mediaById,
		sourceOwner: decoderOwner(options),
		exact: options.exact === true,
		videoCache: options.videoCache,
	});
	const providerResources = new Map<string, TextureUploadDescriptor>();
	const canvas2dDiagnostics: SceneFrameDiagnostic[] = [];
	// One materializer instance for the whole frame: prepare derives the source
	// descriptor through it and the render pass list reuses that same result.
	const materializers = createSceneTextureMaterializers({
		mediaById,
		tracks,
		projectId: options.projectId,
		decodedSamples,
		providerResources,
		rasterizer: options.rasterizer,
		canvas2d: options.canvas2d === true,
		exact: options.exact === true,
		diagnostics: canvas2dDiagnostics,
		resources: options.resources,
	});
	const frameIndex = nextFrameSubmissionIndex++;
	// The renderer/Session namespace is this surface's isolation key. Prepare,
	// render and presented feedback all derive texture ids and provider
	// identity from it, so a concurrent surface (project cover, export, nested
	// capture) can never share a compositor store name with the live preview.
	const scope = options.resources.namespace;
	const preparedFrames = new Map<string, PreparedFrameIdentity>();
	const contributions = await buildContributions({
		metadata,
		request: frameRequest,
		mediaById,
		options,
		providerResources,
		decodedSamples,
		frameIndex,
		materializers,
		preparedFrames,
		scope,
		previewCapture: captureKey
			? { key: captureKey, id: captureId, generation: captureGeneration }
			: undefined,
	});
	const motionGaugeStatuses = await prepareMotionGaugeContributions({
		metadata,
		contributions,
		mediaById,
		decodedSamples,
		options,
	});
	options.resources.assertActive();
	const prepared = await buildSceneFrame(
		{ ...frameRequest, contributions },
		materializers,
	);
	try {
		options.resources.assertActive();
	} catch (error) {
		// Disposed while the frame was materializing: the caller never gets a
		// release handle, so drain the frame's own snapshots here.
		prepared.release();
		throw error;
	}
	// Prepare submissions upload rear/aux samples the render pass list samples
	// by id; keep those exact descriptors registered for this frame.
	let textures: TextureUploadDescriptor[];
	try {
		textures = await materializeCubeLuts(
			prepared.frame,
			prepared.textures,
			options.projectId,
		);
		options.resources.assertActive();
	} catch (error) {
		prepared.release();
		throw error;
	}
	const textureIds = new Set(textures.map((texture) => texture.id));
	for (const identity of preparedFrames.values()) {
		for (const texture of identity.textures) {
			if (textureIds.has(texture.id)) continue;
			textureIds.add(texture.id);
			textures.push(texture);
		}
	}
	// Every descriptor this surface renders carries the surface namespace in its
	// texture id. Two surfaces preparing the same occurrence (live preview plus
	// a project-cover or export capture) therefore own distinct compositor
	// store entries; neither can replace the other's decoded sample.
	const scoped = namespaceIndependentFrame(
		{ ...prepared.frame, frameIndex },
		textures,
		scope,
		{
			transformPass: (pass) => {
				if (pass.namespace)
					options.resources.trackProgramNamespace(pass.namespace);
				return scopePassIdentity(pass, scope);
			},
		},
	);
	// Every descriptor a provider submission renders carries this frame's
	// host submission identity, so readbacks encoded for it are reported
	// against the same index the provider saw in prepare/presented feedback.
	const preparedFrame: PreparedSceneFrame = {
		...prepared,
		frame: scoped.frame,
		textures: scoped.textures,
	};
	// The inspector borrows only texture ids from this render surface. Its
	// capture pass never enters the main scene or starts another decode.
	const sphereTarget = options.panoramaSphere;
	const sphereEntry =
		sphereTarget &&
		metadata.entries.find(
			(entry) =>
				entry.type === "video" &&
				entry.elementId === sphereTarget.elementId &&
				entry.trackId === sphereTarget.trackId &&
				(entry.raw as JsonRecord).mediaId === sphereTarget.mediaId,
		);
	const sphereAsset = sphereTarget && mediaById.get(sphereTarget.mediaId);
	const sphereSample =
		sphereEntry && decodedSamples.get(sphereEntry.occurrenceId);
	const panoramaSphere =
		sphereTarget && sphereEntry && sphereAsset && sphereSample
			? readPreparedPanoramaSphere({
					frame: scoped.frame,
					textureId: scope + sourceTextureId(sphereEntry),
					element: sphereEntry.raw as VideoElement,
					asset: sphereAsset,
					localTime: sphereEntry.localTime ?? 0,
					sourcePtsUs: Math.round(sphereSample.timestamp * 1_000_000),
					namespace: sphereTarget.namespace,
					previewOverride: options.panoramaPreviewOverrides?.get(
						sphereEntry.elementId,
					),
				})
			: undefined;
	const release = options.resources.trackPreparedFrame(preparedFrame.release);
	const frame: PreparedSceneFrame = {
		...preparedFrame,
		release,
		panoramaSphere,
		motionGaugeStatuses,
	};
	// Presentation feedback is keyed by both the prepared wrapper and its
	// descriptor, because callers hand either shape to the renderer.
	const plan: FramePresentationPlan = {
		frameIndex,
		surfaceId: scope,
		entries: metadata.entries.flatMap((entry) => {
			const sample = decodedSamples.get(entry.occurrenceId);
			if (!sample || !Number.isFinite(sample.timestamp)) return [];
			const identity = preparedFrames.get(entry.occurrenceId);
			return [
				{
					instanceKey: entry.occurrenceId,
					sourcePtsUs: Math.round(sample.timestamp * 1_000_000),
					sourceTextureId: `${scope}${
						identity?.sourceTextureId ?? sourceTextureId(entry)
					}`,
					sourceWidth: identity?.sourceWidth ?? sample.width,
					sourceHeight: identity?.sourceHeight ?? sample.height,
					...(identity?.auxTextureId
						? { auxTextureId: `${scope}${identity.auxTextureId}` }
						: {}),
				},
			];
		}),
	};
	preparedFramePlans.set(frame, plan);
	preparedFramePlans.set(frame.frame, plan);
	// Rust resolved which occurrences are active; the decoded samples are the
	// exact pixels this frame will present. Join them once for consumers.
	const sourceFrames = frameSourceObservations(
		metadata.entries,
		decodedSamples,
	).map((source) => ({
		...source,
		previewSessionId: options.previewSessionId,
		surfaceId: scope,
		frameIndex,
	}));
	attachSourceFrames(frame, sourceFrames);
	options.resources.reportDiagnostics([
		...prepared.diagnostics,
		...canvas2dDiagnostics,
	]);
	if (canvas2dDiagnostics.length === 0) return frame;
	const frameWithDiagnostics: PreparedSceneFrame = {
		...frame,
		diagnostics: [...prepared.diagnostics, ...canvas2dDiagnostics],
	};
	attachSourceFrames(frameWithDiagnostics, sourceFrames);
	preparedFramePlans.set(frameWithDiagnostics, plan);
	preparedFramePlans.set(frameWithDiagnostics.frame, plan);
	return frameWithDiagnostics;
}
