import type {
	ProjectDocument,
	SessionRenderRequest,
} from "@rimecut/api/headless";
import type {
	FrameReadback,
	ProgramPassSubmission,
	RenderFrameContext,
} from "@rimecut/api/plugin";
import { registerDefaultEffects } from "@/lib/effects";
import { registerDefaultTransitions } from "@/lib/transitions";
import { registerDefaultMasks } from "@/lib/masks";
import type { MediaAsset } from "@/lib/media/types";
import type { MotionGaugePoseSampler } from "@/services/renderer/motion-gauge";
import type { RendererVideoCache } from "@/services/renderer/video-cache-resolver";
import type { PanoramaSphereTarget } from "@/services/renderer/panorama-sphere-frame";
import type { TextureUploadDescriptor } from "@/services/renderer/compositor/types";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import type {
	TScene,
	SceneTracks,
	TimelineElement,
} from "@/lib/timeline/types";
import {
	prepareHostSceneFrame,
	type PanoramaPreviewOverrides,
	type HostSceneResources,
} from "@/services/renderer/scene-frame-host";
import type {
	PreparedSceneFrame,
	SceneFrameMetadata,
	SceneFrameRequest,
	SceneRecipeRasterizer,
} from "@/services/renderer/scene-frame-adapter";

export interface WorkerGyroRuntime {
	readonly sampleSourcePose?: MotionGaugePoseSampler;
	prepare(
		assetId: string,
		mediaAsset: Readonly<Record<string, unknown>>,
		params: Readonly<Record<string, unknown>>,
		timestampUs: number,
	): Promise<void>;
	frameContribution(context: RenderFrameContext): Record<string, unknown>;
}

export interface WorkerPanoramaFrameRuntime {
	frameContribution(context: RenderFrameContext): Record<string, unknown>;
}
export type WorkerPanoramaPreviewOverrides = readonly (readonly [
	string,
	Partial<Record<"pan" | "tilt" | "roll" | "fov" | "distortion", number>> & {
		inspection?: string;
	},
])[];
export type WorkerPreviewElementPatch = Readonly<{
	elementId: string;
	/** Qualified property previews affect only the originating track. */
	trackId?: string;
	/** Shallow element patch: `params`/`masks`/`effects` etc. replace whole. */
	patch: Readonly<Partial<TimelineElement>>;
}>;

export function initializeWorkerRenderRegistries(): void {
	registerDefaultEffects();
	registerDefaultTransitions();
	registerDefaultMasks();
}

function panoramaOverridesMap(
	overrides: WorkerPanoramaPreviewOverrides,
): PanoramaPreviewOverrides | undefined {
	if (overrides.length === 0) return undefined;
	return new Map(overrides);
}

function prepareGyroFromMetadata({
	metadata,
	mediaAssets,
	gyroRuntime,
}: {
	metadata: SceneFrameMetadata;
	mediaAssets: readonly MediaAsset[];
	gyroRuntime: WorkerGyroRuntime;
}): Promise<void> {
	const mediaById = new Map(mediaAssets.map((asset) => [asset.id, asset]));
	return (async () => {
		for (const entry of metadata.entries) {
			if (entry.type !== "video" || entry.sourceTime === undefined) continue;
			if (entry.params["gyro.enabled"] !== true) continue;
			const raw =
				typeof entry.raw === "object" && entry.raw !== null
					? (entry.raw as Record<string, unknown>)
					: {};
			const mediaId = raw.mediaId;
			if (typeof mediaId !== "string") continue;
			const asset = mediaById.get(mediaId);
			if (!asset) continue;
			await gyroRuntime.prepare(
				asset.id,
				asset,
				entry.params,
				(Number(entry.sourceTime) / TICKS_PER_SECOND) * 1_000_000,
			);
		}
	})();
}

export interface WorkerFrameEvaluationOptions {
	readonly videoCache?: RendererVideoCache;
	readonly previewCaptureKey?: string;
	readonly rasterizer: SceneRecipeRasterizer;
	readonly resources: HostSceneResources;
	readonly gyroRuntime?: WorkerGyroRuntime;
	readonly strictMotionGauges?: boolean;
	readonly panoramaRuntime?: WorkerPanoramaFrameRuntime;
	readonly panoramaPreviewOverrides?: WorkerPanoramaPreviewOverrides;
	readonly panoramaSphere?: PanoramaSphereTarget;
	readonly panoramaOutputTapRequested?: boolean;
	/** Same-frame prepare submission; supplied by the Worker's compositor. */
	readonly runProgramPasses?: (
		submission: ProgramPassSubmission,
		textures?: readonly TextureUploadDescriptor[],
	) => Promise<readonly FrameReadback[]>;
}

/** Shared provider preparation for preview and offline export; Rust still owns geometry. */
export function prepareWorkerSceneFrame(
	request: SceneFrameRequest,
	mediaAssets: readonly MediaAsset[],
	options: WorkerFrameEvaluationOptions & {
		readonly projectId: string;
		readonly exact: boolean;
	},
): Promise<PreparedSceneFrame> {
	const { gyroRuntime, panoramaRuntime } = options;
	return prepareHostSceneFrame(request, mediaAssets, {
		...options,
		motionGaugePoseSampler: gyroRuntime?.sampleSourcePose,
		panoramaPreviewOverrides: panoramaOverridesMap(
			options.panoramaPreviewOverrides ?? [],
		),
		frameContributions: [
			...(gyroRuntime
				? [
						(context: RenderFrameContext) =>
							gyroRuntime.frameContribution(context),
					]
				: []),
			...(panoramaRuntime
				? [
						(context: RenderFrameContext) =>
							panoramaRuntime.frameContribution(context),
					]
				: []),
		],
		prepareMetadata: gyroRuntime
			? (metadata) =>
					prepareGyroFromMetadata({ metadata, mediaAssets, gyroRuntime })
			: undefined,
	});
}

/** Evaluates a portable project snapshot entirely inside the Worker. */
export async function evaluateWorkerFrame(
	document: ProjectDocument,
	request: SessionRenderRequest & {
		readonly previewElementPatches?: readonly WorkerPreviewElementPatch[];
	},
	mediaAssets: readonly MediaAsset[],
	options: WorkerFrameEvaluationOptions,
): Promise<PreparedSceneFrame> {
	const { panoramaPreviewOverrides = [], rasterizer, resources } = options;
	const sceneRef = document.scenes.find(
		(scene) => scene.sceneId === request.sceneId,
	);
	if (!sceneRef) throw new Error(`scene not found: ${request.sceneId}`);
	const scene = sceneRef.payload as unknown as TScene;
	if (!scene.tracks?.main || !Array.isArray(scene.tracks.overlay)) {
		throw new Error(
			`scene payload is not a portable TScene: ${request.sceneId}`,
		);
	}
	const settings = document.renderSettings;
	if (!settings) throw new Error("project renderSettings are missing");
	const timelineTime = Math.round(
		(request.timeMicroseconds * TICKS_PER_SECOND) / 1_000_000,
	);
	const previewElementPatches = request.previewElementPatches;
	let tracks = scene.tracks;
	if (previewElementPatches?.length) {
		const patchById = new Map(
			previewElementPatches
				.filter((patch) => patch.trackId === undefined)
				.map(({ elementId, patch }) => [elementId, patch]),
		);
		const patchByReference = new Map(
			previewElementPatches
				.filter((patch) => patch.trackId !== undefined)
				.map(({ trackId, elementId, patch }) => [
					`${trackId}\u0000${elementId}`,
					patch,
				]),
		);
		const applyToTrack = <TTrack extends SceneTracks["overlay"][number]>(
			track: TTrack,
		): TTrack => {
			const hasPatch = track.elements.some(
				(element) =>
					patchByReference.has(`${track.id}\u0000${element.id}`) ||
					patchById.has(element.id),
			);
			if (!hasPatch) return track;
			const elements = track.elements.map((element) => {
				const patch =
					patchByReference.get(`${track.id}\u0000${element.id}`) ??
					patchById.get(element.id);
				return patch ? ({ ...element, ...patch } as typeof element) : element;
			});
			return { ...track, elements } as TTrack;
		};
		tracks = {
			...scene.tracks,
			overlay: scene.tracks.overlay.map(applyToTrack),
			main: applyToTrack(scene.tracks.main),
		} satisfies SceneTracks;
	}

	const frameRequest: SceneFrameRequest = {
		payload: {
			...(sceneRef.payload as Record<string, unknown>),
			tracks,
		},
		time: timelineTime,
		width: request.width,
		height: request.height,
		positionScale: 1,
		background: settings.background,
	};
	return prepareWorkerSceneFrame(frameRequest, mediaAssets, {
		...options,
		rasterizer,
		resources,
		projectId: document.projectId,
		exact: false,
		panoramaPreviewOverrides,
	});
}
