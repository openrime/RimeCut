import type { EditorCore } from "@/core";
import { buildElementFromMedia } from "@/lib/timeline/element-utils";
import { probeVideoFile } from "@/lib/media/mediabunny";
import { registerVideoPosterBackgroundTask } from "@/lib/media/video-poster";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import type { MediaAsset } from "@/lib/media/types";
import type { VideoProviderId } from "@/lib/genai/video/types";
import { getSceneVideoInstanceKey } from "@/services/renderer/scene-video-instances";
import {
	mediaTimeFromSeconds,
	mediaTimeToSeconds,
} from "@/lib/wasm/media-time";
import { useDownloadTracker } from "@/stores/download-tracker";
import { checkMediaAdmission } from "@/lib/media/media-admission";
import { useMediaAdmissionStore } from "@/stores/media-admission-store";

const VIDEO_PROVIDER_LABELS: Record<VideoProviderId, string> = {
	seedance: "Seedance",
	"minimax-h3": "MiniMax H3",
};
export interface InsertGenaiVideoResult {
	name: string;
	mediaId: string;
	startTimeSeconds: number;
	durationSeconds: number;
	reusedExistingAsset: boolean;
}

/** Stable MediaAsset id qualified by provider and remote task id. */
export function genaiVideoMediaAssetId({
	provider,
	taskId,
}: {
	provider: VideoProviderId;
	taskId: string;
}): string {
	return `genai-video-${provider}-${taskId}`;
}

/** Materialize a generated provider video and insert it on the timeline. */
export async function insertGenaiVideoIntoTimeline({
	editor,
	provider,
	taskId,
	videoUrl,
	prompt,
	model,
	aspectRatio,
	resolution,
	durationSeconds,
	startTimeSeconds,
}: {
	editor: EditorCore;
	provider: VideoProviderId;
	taskId: string;
	videoUrl: string;
	prompt: string;
	model: string;
	aspectRatio: string;
	resolution: string;
	durationSeconds: number;
	startTimeSeconds?: number;
}): Promise<InsertGenaiVideoResult> {
	const project = editor.project.getActive();
	const projectId = project.metadata.id;
	const mediaAssetId = genaiVideoMediaAssetId({ provider, taskId });
	const downloadId = `genai-video:${provider}:${taskId}`;
	const label = firstLine(prompt, 60);
	const providerLabel = VIDEO_PROVIDER_LABELS[provider];

	const tracker = useDownloadTracker.getState();
	const started = tracker.beginDownload({
		id: downloadId,
		label: `${providerLabel}: ${label}`,
	});

	try {
		const existing = editor.media
			.getAssets()
			.find((asset) => asset.id === mediaAssetId);

		const asset: MediaAsset =
			existing ??
			(await materializeVideoAsset({
				editor,
				projectId,
				mediaAssetId,
				provider,
				taskId,
				videoUrl,
				prompt,
				model,
				aspectRatio,
				durationSeconds,
				resolution,
			}));

		const startTime =
			startTimeSeconds !== undefined
				? mediaTimeFromSeconds({ seconds: startTimeSeconds })
				: editor.playback.getCurrentTime();
		const clipDuration = asset.duration ?? durationSeconds;
		const duration = mediaTimeFromSeconds({ seconds: clipDuration });

		const element = buildElementFromMedia({
			mediaId: asset.id,
			mediaType: "video",
			name: asset.name,
			duration,
			startTime,
		});
		await editor.timeline.insertElement({
			placement: { mode: "auto", trackType: "video" },
			element,
		});

		// Warm the actual preview decoder owner before returning; generated clips
		// must not prepare an unused main-thread cache while Preview uses Worker.
		// We seek to the MEDIA time that the current playhead maps to
		// (not media time 0) — because if the user's playhead is in the
		// middle of the clip's range (e.g. inserted at second 5, playhead
		// at second 8) the renderer immediately asks for frame at media
		// time 3, and warming frame 0 wouldn't cover it. `frameCoversTime`
		// is strict about the held frame; seeking to the wrong target
		// leaves the preview black.
		const playheadTicks = editor.playback.getCurrentTime();
		const clipStartTicks = element.startTime;
		const trimStartTicks = element.trimStart;
		const mediaTicks = playheadTicks - clipStartTicks + trimStartTicks;
		const mediaSeconds = mediaTimeToSeconds({
			time: (mediaTicks > 0 ? mediaTicks : 0) as typeof playheadTicks,
		});
		console.log(
			`[genai] warming video-cache mediaId=${asset.id} → media-time=${mediaSeconds.toFixed(3)}s`,
		);
		try {
			const scene = editor.scenes.getActiveScene();
			const selected = editor.selection.getSnapshot().selectedElements;
			const track = [scene.tracks.main, ...scene.tracks.overlay].find(
				(candidate) =>
					candidate.elements.some(
						(clip) =>
							clip.type === "video" &&
							clip.mediaId === asset.id &&
							selected.some(
								(entry) =>
									entry.trackId === candidate.id && entry.elementId === clip.id,
							),
					),
			);
			const inserted = track?.elements.find(
				(clip) =>
					clip.type === "video" &&
					clip.mediaId === asset.id &&
					selected.some((entry) => entry.elementId === clip.id),
			);
			if (!track || !inserted)
				throw new Error("Inserted video occurrence is unavailable");
			const warmed = await editor.playback.warmVideoFrame({
				mediaId: asset.id,
				source: asset.source,
				time: mediaSeconds,
				instanceKey: getSceneVideoInstanceKey(scene, track.id, inserted.id),
			});
			if (!warmed)
				throw new Error("Inserted video frame warmup was unavailable");
			console.log(
				`[genai] warm-up done for ${asset.id} (playhead=${mediaTimeToSeconds({ time: playheadTicks }).toFixed(3)}s, clipStart=${mediaTimeToSeconds({ time: clipStartTicks }).toFixed(3)}s)`,
			);
			// Force one more renderer invalidate after the pipeline notify.
			// Belt-and-suspenders: the videoCache subscriber in PreviewCanvas
			// should already have invalidated on the warmup notification,
			// but there's a race with React commits — the render tree effect
			// runs on `mediaAssets` / `tracksVersion` change, and if it
			// commits after the notify the invalidate fires against a stale
			// scene. Re-invalidate here so the next rAF renders against the
			// committed scene with the warm pipeline.
			editor.renderer.invalidate();
		} catch (err) {
			console.warn("[genai] video-cache warm-up failed:", err);
		}

		return {
			name: asset.name,
			mediaId: asset.id,
			startTimeSeconds: mediaTimeToSeconds({ time: startTime }),
			durationSeconds: clipDuration,
			reusedExistingAsset: existing !== undefined,
		};
	} finally {
		if (started)
			useDownloadTracker.getState().finishDownload({ id: downloadId });
	}
}

async function materializeVideoAsset({
	editor,
	projectId,
	mediaAssetId,
	provider,
	taskId,
	videoUrl,
	prompt,
	model,
	aspectRatio,
	durationSeconds,
	resolution,
}: {
	editor: EditorCore;
	projectId: string;
	mediaAssetId: string;
	provider: VideoProviderId;
	taskId: string;
	videoUrl: string;
	prompt: string;
	model: string;
	aspectRatio: string;
	durationSeconds: number;
	resolution: string;
}): Promise<MediaAsset> {
	const response = await fetch("/api/genai/proxy", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			route: `${provider}-fetch-video`,
			fetchUrl: videoUrl,
		}),
	});
	if (!response.ok) {
		throw new Error(
			`Failed to download generated video (HTTP ${response.status}).`,
		);
	}
	const blob = await response.blob();
	const file = new File(
		[blob],
		`${VIDEO_PROVIDER_LABELS[provider]} - ${firstLine(prompt, 40)}.mp4`,
		{
			type: blob.type || "video/mp4",
			lastModified: Date.now(),
		},
	);

	// Extract width/height/fps/thumbnail via mediabunny — same path
	// normal file imports take in `processMediaAssets`. Without these
	// fields the compositor cannot decode/play the clip.
	let width: number | undefined;
	let height: number | undefined;
	let fps: number | undefined;
	let hasAudio = false;
	let rotation: number | undefined;
	let assetDuration = durationSeconds;
	const pluginMetadata: Record<string, unknown> = {};
	const admission = await checkMediaAdmission({ kind: "file", file });
	if (!admission.admitted) {
		if (admission.rejection) {
			useMediaAdmissionStore.getState().showRejections([admission.rejection]);
		}
		throw new Error(
			admission.rejection?.cause ??
				"Generated video rejected: unsupported media version",
		);
	}

	try {
		const videoData = await probeVideoFile({ source: { kind: "file", file } });
		width = videoData.width;
		height = videoData.height;
		fps = Number.isFinite(videoData.fps)
			? Math.round(videoData.fps)
			: undefined;
		hasAudio = videoData.hasAudio;
		rotation = videoData.rotation || undefined;
		if (Number.isFinite(videoData.duration) && videoData.duration > 0) {
			assetDuration = videoData.duration;
		}
		const detectorMetadata = await injectionDispatcher.dispatchAsync(
			"media.probe",
			{
				id: mediaAssetId,
				source: { kind: "file", file },
				width: videoData.width ?? 0,
				height: videoData.height ?? 0,
				duration: videoData.duration ?? 0,
				mediaType: "video",
			},
		);
		Object.assign(pluginMetadata, ...detectorMetadata);
	} catch (err) {
		console.warn("[genai] Failed to probe Seedance video metadata:", err);
	}

	const asset: MediaAsset = {
		id: mediaAssetId,
		name: `${VIDEO_PROVIDER_LABELS[provider]}: ${firstLine(prompt, 60)}`,
		type: "video",
		source: { kind: "file", file },
		size: file.size,
		lastModified: file.lastModified,
		duration: assetDuration,
		width,
		height,
		fps,
		hasAudio,
		rotation,
		...pluginMetadata,
		genaiVideo: {
			provider,
			providerTaskId: taskId,
			model,
			prompt,
			aspectRatio,
			durationSeconds: assetDuration,
			resolution,
			createdAt: new Date().toISOString(),
			sourceUrl: videoUrl,
		},
	};
	registerVideoPosterBackgroundTask({ asset });

	const saved = await editor.media.addMediaAsset({ projectId, asset });
	if (!saved) {
		throw new Error(
			`Failed to save "${asset.name}" to the project media library.`,
		);
	}

	// The in-memory `saved.file` is `new File([blob], ...)` built from a
	// `fetch(...).blob()`. mediabunny happily reads metadata from that,
	// but the video-cache decoder stalls on continuous playback — the
	// preview shows a black frame after the first pull. Reloading from
	// OPFS returns an on-disk-backed File that behaves identically to
	// what a project reload produces, and playback works. See
	// `MediaManager.refreshAsset` for the swap details.
	const opfsBacked = await editor.media.refreshAsset({
		projectId,
		id: saved.id,
	});
	return opfsBacked ?? saved;
}

function firstLine(text: string, maxLen: number): string {
	const line = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
	return line.length > maxLen ? `${line.slice(0, maxLen).trim()}…` : line;
}
