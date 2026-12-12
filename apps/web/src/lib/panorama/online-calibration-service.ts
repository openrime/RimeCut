import type { OnlineCalibrationUiState } from "@rimecut/api";
import type { MediaAsset } from "@/lib/media/types";
import type { EditorCore } from "@/core";
import type { SceneTracks, VideoElement } from "@/lib/timeline";
import { getElementLocalTime } from "@/lib/animation";
import { getPropertySourceTime } from "@/lib/plugins/property-source-time";
import { featureRegistry } from "@/lib/plugins/registry";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { generateUUID } from "@/utils/id";
import { isEditorOperationLocked } from "@/lib/editor-operation-lock";
import {
	ONLINE_CALIBRATION_CAPABILITY,
	getEffectivePanoramaCalibration,
	getOnlinePanoramaCalibration,
	getOriginalPanoramaCalibration,
	isDualLensCalibration,
	isOnlineCalibrationSourceSupported,
	type OnlineCalibrationAdapter,
	type OnlineCalibrationProvider,
	type OnlineCalibrationProviderContext,
	type OnlineCalibrationRequest,
	type OnlinePanoramaCalibration,
	type SampledCalibrationSolver,
} from "@rimecut/panorama-contract";
import { createSampledCalibrationAdapter } from "./online-calibration-adapter";
import { OnlineCalibrationController } from "./online-calibration-controller";

/** Stable availability codes consumed by the optional panorama plugin UI. */
export type OnlineCalibrationUnavailableReason =
	| "no-project"
	| "no-element"
	| "not-video"
	| "no-media"
	| "missing-source-calibration"
	| "provider-unavailable"
	| "unsupported-source-format"
	| "playing"
	| "busy";

export interface OnlineCalibrationAvailability {
	readonly enabled: boolean;
	readonly reason?: OnlineCalibrationUnavailableReason;
}

/**
 * Host seam for the full online-calibration workflow. The controller owns task
 * identity/cancellation/publication; this service resolves project media,
 * source-time mapping, provider execution and asset persistence.
 */
export interface OnlineCalibrationService {
	subscribe(listener: () => void): () => void;
	getState(): OnlineCalibrationUiState;
	getAvailability(elementId: string): OnlineCalibrationAvailability;
	start(elementId: string): Promise<void>;
	reset(mediaId: string): Promise<void>;
	cancel(): void;
}

export interface OnlineCalibrationServiceDeps {
	/** Capability lookup is deferred so late plugin registration is honoured. */
	getProvider?: () => OnlineCalibrationProvider | undefined;
	createAdapter?: (
		asset: MediaAsset,
		createSolver: () => SampledCalibrationSolver,
	) => OnlineCalibrationAdapter;
	/**
	 * Native binary transport is optional. Hosts without it must not pass an
	 * always-rejecting function, because providers gate their native path on
	 * this field being present (`@rimecut/panorama-contract`).
	 */
	loadNativeInvoke?: () => Promise<
		OnlineCalibrationProviderContext["invokeNativeBinary"] | undefined
	>;
}

type ResolvedTarget =
	| {
			readonly ok: true;
			readonly projectId: string;
			readonly sceneId: string;
			readonly mediaId: string;
			readonly elementId: string;
			readonly element: VideoElement;
			readonly asset: MediaAsset;
			readonly provider: OnlineCalibrationProvider;
			readonly original: NonNullable<
				ReturnType<typeof getOriginalPanoramaCalibration>
			>;
			readonly current: NonNullable<
				ReturnType<typeof getEffectivePanoramaCalibration>
			>;
			readonly previous: OnlinePanoramaCalibration | undefined;
	  }
	| { readonly ok: false; readonly reason: OnlineCalibrationUnavailableReason };

function findVideoElement(
	tracks: SceneTracks,
	elementId: string,
): VideoElement | undefined {
	const videoTracks = [
		tracks.main,
		...tracks.overlay.filter((track) => track.type === "video"),
	];
	for (const track of videoTracks) {
		const element = track.elements.find(
			(candidate) => candidate.id === elementId,
		);
		if (element?.type === "video") return element;
	}
	return undefined;
}

/**
 * Resolve the source time displayed at the current timeline time. A presented
 * frame wins only when it belongs to the current element-local time; otherwise
 * the authored trim/retime mapping is authoritative. Both results are media
 * ticks (120 kHz), never decode packet order.
 */
function resolveSourceTime(
	editor: EditorCore,
	element: VideoElement,
	timelineTime: number,
): number {
	const localTime = getElementLocalTime({
		timelineTime,
		elementStartTime: element.startTime,
		elementDuration: element.duration,
	});
	const presented = editor.renderer.getPresentedSourceFrame(element.id);
	if (presented && Math.abs(presented.elementLocalTime - localTime) < 1) {
		return Math.max(0, Math.round(presented.sourcePtsUs * 0.12));
	}
	return Math.max(0, Math.round(getPropertySourceTime(element, timelineTime)));
}

export function createOnlineCalibrationService(
	editor: EditorCore,
	deps: OnlineCalibrationServiceDeps = {},
): OnlineCalibrationService {
	const controller = new OnlineCalibrationController();
	const getProvider =
		deps.getProvider ??
		(() =>
			featureRegistry.getCapabilityLookup().get(ONLINE_CALIBRATION_CAPABILITY));
	const createAdapter =
		deps.createAdapter ??
		((asset, createSolver) =>
			createSampledCalibrationAdapter(asset.source, createSolver));
	const loadNativeInvoke =
		deps.loadNativeInvoke ??
		(async () => {
			if (getCurrentPlatform() === "web") return undefined;
			try {
				const { invokeNativeBinary } = await import("@rimecut/native-host");
				return invokeNativeBinary;
			} catch (error) {
				console.warn(
					"[online-calibration] native binary bridge unavailable",
					error,
				);
				return undefined;
			}
		});

	function resolveTarget(elementId: string): ResolvedTarget {
		if (editor.playback.getIsPlaying()) return { ok: false, reason: "playing" };
		const project = editor.project.getActiveOrNull();
		if (!project) return { ok: false, reason: "no-project" };
		const scene = editor.scenes.getActiveSceneOrNull();
		if (!scene) return { ok: false, reason: "no-project" };
		const element = findVideoElement(scene.tracks, elementId);
		if (!element) {
			const anyElement = [
				scene.tracks.main,
				...scene.tracks.overlay,
				...scene.tracks.audio,
			].some((track) => track.elements.some((item) => item.id === elementId));
			return {
				ok: false,
				reason: anyElement ? "not-video" : "no-element",
			};
		}
		const asset = editor.media
			.getAssets()
			.find((candidate) => candidate.id === element.mediaId);
		if (!asset) return { ok: false, reason: "no-media" };
		const original = getOriginalPanoramaCalibration(asset);
		if (!original || !isDualLensCalibration(original))
			return { ok: false, reason: "missing-source-calibration" };
		const current = getEffectivePanoramaCalibration(asset);
		if (!current || !isDualLensCalibration(current))
			return { ok: false, reason: "missing-source-calibration" };
		const provider = getProvider();
		if (!provider) return { ok: false, reason: "provider-unavailable" };
		if (
			!isOnlineCalibrationSourceSupported(
				asset.source,
				provider.supportedSourceExtensions,
			)
		)
			return { ok: false, reason: "unsupported-source-format" };
		return {
			ok: true,
			projectId: project.metadata.id,
			sceneId: scene.id,
			mediaId: asset.id,
			elementId: element.id,
			element,
			asset,
			provider,
			original,
			current,
			previous: getOnlinePanoramaCalibration(asset),
		};
	}

	const isCurrentTarget = (
		target: Extract<ResolvedTarget, { ok: true }>,
		session: unknown,
	) => {
		if (editor.playback.getIsPlaying()) return false;
		if (editor.getHeadlessSession() !== session) return false;
		const project = editor.project.getActiveOrNull();
		if (!project || project.metadata.id !== target.projectId) return false;
		const scene = editor.scenes.getActiveSceneOrNull();
		if (!scene || scene.id !== target.sceneId) return false;
		const element = findVideoElement(scene.tracks, target.elementId);
		if (!element || element.mediaId !== target.mediaId) return false;
		const asset = editor.media
			.getAssets()
			.find((candidate) => candidate.id === target.mediaId);
		return asset?.source === target.asset.source;
	};

	return {
		subscribe(listener) {
			const unsubscribeState = controller.subscribe(listener);
			const unsubscribeRegistry = featureRegistry.subscribe(listener);
			const unsubscribePlayback = editor.playback.subscribe(listener);
			return () => {
				unsubscribeState();
				unsubscribeRegistry();
				unsubscribePlayback();
			};
		},
		getState: () => controller.getState(),
		getAvailability(elementId) {
			if (controller.isLocked || isEditorOperationLocked())
				return { enabled: false, reason: "busy" };
			const target = resolveTarget(elementId);
			return target.ok
				? { enabled: true }
				: { enabled: false, reason: target.reason };
		},
		cancel() {
			controller.cancel();
		},
		async start(elementId) {
			if (controller.isLocked || isEditorOperationLocked()) return;
			const target = resolveTarget(elementId);
			if (!target.ok) {
				console.warn(
					`[online-calibration] unavailable (${target.reason}) for element ${elementId}`,
				);
				return;
			}
			const session = editor.getHeadlessSession();
			const traceId = generateUUID();
			const timelineTime = Number(editor.playback.getCurrentTime());
			const request: OnlineCalibrationRequest = {
				version: 1,
				traceId,
				projectId: target.projectId,
				mediaId: target.mediaId,
				elementId: target.elementId,
				timelineTime,
				sourceTime: resolveSourceTime(editor, target.element, timelineTime),
				original: target.original,
				current: target.current,
			};
			editor.renderer.beginCalibrationPresentation(
				traceId,
				target.mediaId,
				target.elementId,
				performance.now(),
			);
			let published = false;
			const commit = async (
				value: OnlinePanoramaCalibration | undefined,
				isCurrent: () => boolean,
			) => {
				if (!isCurrent()) return;
				await editor.media.updateMediaAssetMetadata({
					projectId: target.projectId,
					mediaId: target.mediaId,
					patch: { onlinePanoramaCalibration: value },
					isCurrent,
				});
				if (value && !published && isCurrent()) {
					published = true;
					editor.renderer.markCalibrationCommitted(
						traceId,
						editor.media.getAssets(),
					);
				}
			};
			// Provider creation/execution is inside `run` so a failed native probe
			// or unavailable provider becomes a diagnostic state, not a dead task.
			const adapter: OnlineCalibrationAdapter = {
				async run(runRequest, context) {
					const invokeNativeBinary = await loadNativeInvoke();
					context.signal.throwIfAborted();
					const providerAdapter = target.provider.createAdapter({
						source: target.asset.source,
						createSampledAdapter: (createSolver) =>
							createAdapter(target.asset, createSolver),
						...(invokeNativeBinary ? { invokeNativeBinary } : {}),
					});
					return providerAdapter.run(runRequest, context);
				},
			};
			try {
				await controller.run({
					request,
					adapter,
					commit,
					previous: target.previous,
					isValid: () => isCurrentTarget(target, session),
				});
			} finally {
				if (!published) editor.renderer.cancelCalibrationPresentation(traceId);
			}
		},
		async reset(mediaId) {
			if (controller.isLocked || isEditorOperationLocked()) return;
			const project = editor.project.getActiveOrNull();
			if (!project) return;
			const asset = editor.media
				.getAssets()
				.find((candidate) => candidate.id === mediaId);
			if (!asset) return;
			const projectId = project.metadata.id;
			const source = asset.source;
			const session = editor.getHeadlessSession();
			const isValid = () => {
				if (editor.getHeadlessSession() !== session) return false;
				const active = editor.project.getActiveOrNull();
				if (!active || active.metadata.id !== projectId) return false;
				const current = editor.media
					.getAssets()
					.find((candidate) => candidate.id === mediaId);
				return current?.source === source;
			};
			const commit = async (
				value: OnlinePanoramaCalibration | undefined,
				isCurrent: () => boolean,
			) => {
				if (!isCurrent()) return;
				await editor.media.updateMediaAssetMetadata({
					projectId,
					mediaId,
					patch: { onlinePanoramaCalibration: value },
					isCurrent,
				});
			};
			await controller.reset(mediaId, commit, isValid);
		},
	};
}
