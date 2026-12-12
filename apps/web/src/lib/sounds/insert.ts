import type { EditorCore } from "@/core";
import { buildElementFromMedia } from "@/lib/timeline/element-utils";
import {
	mediaTimeFromSeconds,
	mediaTimeToSeconds,
	type MediaTime,
} from "@/lib/wasm/media-time";
import type { MediaAsset } from "@/lib/media/types";
import type { SoundEffect } from "@/lib/sounds/types";
import { useDownloadTracker } from "@/stores/download-tracker";

export interface InsertSoundResult {
	name: string;
	mediaId: string;
	startTimeSeconds: number;
	durationSeconds: number;
	reusedExistingAsset: boolean;
}

/**
 * Thrown when a caller tries to start a Freesound download that's already
 * in flight for the same sound id. The UI catches this to suppress its
 * "failed to add" toast — the user just spam-clicked, nothing broke.
 */
export class SoundAlreadyDownloadingError extends Error {
	readonly soundId: number;
	constructor({ soundId, name }: { soundId: number; name: string }) {
		super(`"${name}" is already being downloaded.`);
		this.name = "SoundAlreadyDownloadingError";
		this.soundId = soundId;
	}
}

/** Shared status-bar key for a given Freesound download. */
export function freesoundDownloadKey({ soundId }: { soundId: number }): string {
	return `freesound:${soundId}`;
}

/**
 * Stable MediaAsset ID for a Freesound-materialized clip. Using a fixed
 * id keyed on the Freesound sound id gives us implicit dedup: inserting
 * the same sound twice reuses the existing asset entry.
 */
export function freesoundMediaAssetId({
	soundId,
}: {
	soundId: number;
}): string {
	return `freesound-${soundId}`;
}

const FREESOUND_MP3_MIME = "audio/mpeg";

function pickPreviewExtension(previewUrl: string): string {
	const path = new URL(previewUrl).pathname.toLowerCase();
	if (path.endsWith(".ogg")) return "ogg";
	return "mp3";
}

/**
 * Download a Freesound preview and materialize it as a first-class project
 * `MediaAsset` (OPFS-backed), then insert an `UploadAudioElement` on an
 * auto-picked audio track that points at it. Shared by:
 *   - `SoundsStore.addSoundToTimeline` (UI Add button)
 *   - `add_sound_to_timeline` agent tool
 *
 * Why materialize instead of keeping `sourceType: "library"`?
 * Freesound preview URLs are external and may rotate/expire; the
 * `LibraryAudioElement` path re-fetches from CDN on every project reload.
 * Materializing into the project's own OPFS store gives us:
 *   1) offline playback after the first insert,
 *   2) an Assets-panel entry (visibility + reuse + rename + delete),
 *   3) attribution/license metadata that rides along with the audio for
 *      property panels and future export credits,
 *   4) natural dedup: `MediaAsset.id = "freesound-<soundId>"`.
 *
 * `startTimeSeconds` defaults to the current playhead. Throws on any
 * failure — callers pick their surface (toast vs `AgentToolResult`).
 *
 * Concurrency: `useDownloadTracker` tracks the fetch → decode → insert
 * lifecycle. A second concurrent call for the same sound id is rejected
 * with `SoundAlreadyDownloadingError`.
 */
export async function insertFreesoundIntoTimeline({
	editor,
	sound,
	startTimeSeconds,
}: {
	editor: EditorCore;
	sound: SoundEffect;
	startTimeSeconds?: number;
}): Promise<InsertSoundResult> {
	const audioUrl = sound.previewUrl;
	if (!audioUrl) {
		throw new Error(`Sound "${sound.name}" has no preview URL to download.`);
	}

	const project = editor.project.getActive();
	const projectId = project.metadata.id;
	const mediaAssetId = freesoundMediaAssetId({ soundId: sound.id });
	const downloadId = freesoundDownloadKey({ soundId: sound.id });

	const tracker = useDownloadTracker.getState();
	const started = tracker.beginDownload({
		id: downloadId,
		label: `Freesound: ${sound.name}`,
	});
	if (!started) {
		throw new SoundAlreadyDownloadingError({
			soundId: sound.id,
			name: sound.name,
		});
	}

	try {
		const existing = editor.media
			.getAssets()
			.find((asset) => asset.id === mediaAssetId);

		const asset: MediaAsset =
			existing ??
			(await materializeAsset({
				editor,
				projectId,
				mediaAssetId,
				sound,
				audioUrl,
			}));

		const startTime: MediaTime =
			startTimeSeconds !== undefined
				? mediaTimeFromSeconds({ seconds: startTimeSeconds })
				: editor.playback.getCurrentTime();
		const durationSeconds = asset.duration ?? sound.duration;
		const duration = mediaTimeFromSeconds({ seconds: durationSeconds });

		const element = buildElementFromMedia({
			mediaId: asset.id,
			mediaType: "audio",
			name: asset.name,
			duration,
			startTime,
		});

		await editor.timeline.insertElement({
			placement: { mode: "auto", trackType: "audio" },
			element,
		});

		return {
			name: asset.name,
			mediaId: asset.id,
			startTimeSeconds: mediaTimeToSeconds({ time: startTime }),
			durationSeconds,
			reusedExistingAsset: existing !== undefined,
		};
	} finally {
		useDownloadTracker.getState().finishDownload({ id: downloadId });
	}
}

/**
 * Fetches the preview blob, wraps it as a `File`, and hands it to
 * `MediaManager.addMediaAsset` (which handles OPFS write + IndexedDB
 * metadata + project fps ratchet). Returns the persisted asset.
 */
async function materializeAsset({
	editor,
	projectId,
	mediaAssetId,
	sound,
	audioUrl,
}: {
	editor: EditorCore;
	projectId: string;
	mediaAssetId: string;
	sound: SoundEffect;
	audioUrl: string;
}): Promise<MediaAsset> {
	const response = await fetch(audioUrl);
	if (!response.ok) {
		throw new Error(
			`Failed to download preview for "${sound.name}" (HTTP ${response.status}).`,
		);
	}
	const blob = await response.blob();
	const extension = pickPreviewExtension(audioUrl);
	const file = new File([blob], `Freesound - ${sound.name}.${extension}`, {
		type: blob.type || FREESOUND_MP3_MIME,
		lastModified: Date.now(),
	});

	const asset: MediaAsset = {
		id: mediaAssetId,
		name: `Freesound: ${sound.name}`,
		type: "audio",
		source: { kind: "file", file },
		size: file.size,
		lastModified: file.lastModified,
		duration: sound.duration,
		hasAudio: true,
		freesound: {
			id: sound.id,
			username: sound.username,
			license: sound.license,
			url: sound.url,
			tags: sound.tags,
		},
	};

	const saved = await editor.media.addMediaAsset({ projectId, asset });
	if (!saved) {
		throw new Error(
			`Failed to save "${sound.name}" to the project media library.`,
		);
	}
	return saved;
}
