import type { SceneTracks, VideoTrack } from "@/lib/timeline";

/**
 * Canonical panoramic tracking-frame dimensions. Every producer and consumer
 * (Worker forced-ERP render leg, tracking overlay, provider init) must use
 * these shared constants so coordinate spaces stay consistent.
 */
export const TRACKING_FRAME_WIDTH = 640;
export const TRACKING_FRAME_HEIGHT = 320;

export const NORMAL_TRACKING_MAX_EDGE = 640;

/** Bounds normal-video tracking input while preserving the project aspect ratio. */
export function resolveNormalTrackingFrameSize(
	sourceWidth: number,
	sourceHeight: number,
): { width: number; height: number } {
	const width = Math.max(1, Math.round(sourceWidth));
	const height = Math.max(1, Math.round(sourceHeight));
	const scale = Math.min(1, NORMAL_TRACKING_MAX_EDGE / Math.max(width, height));
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
}

export function forceTrackingParams(
	tracks: SceneTracks,
	mediaId: string,
	elementId: string,
): SceneTracks {
	const videoTracks: VideoTrack[] = [
		tracks.main,
		...tracks.overlay.filter(
			(track): track is VideoTrack => track.type === "video",
		),
	];
	const sourceTrack =
		videoTracks.find((track) =>
			track.elements.some(
				(element) =>
					element.type === "video" &&
					element.id === elementId &&
					element.mediaId === mediaId,
			),
		) ?? tracks.main;
	const main: VideoTrack = {
		...sourceTrack,
		transitions: [],
		elements: sourceTrack.elements
			.filter(
				(element) =>
					element.type === "video" &&
					element.id === elementId &&
					element.mediaId === mediaId,
			)
			.map((element) => ({
				...element,
				animations: undefined,
				params: {
					// Gyro params are inherited verbatim from the element: the
					// forced ERP frame must be rendered through the exact gyro
					// chain (fusion, smoothing, rolling shutter) the preview leg
					// uses, or tracked bboxes drift against the visible frame.
					...element.params,
					opacity: 1,
					"panorama.stitchMode": "direct",
					"panorama.mode": "erp",
					"panorama.pan": 0,
					"panorama.tilt": 0,
					"panorama.roll": 0,
					"transform.positionX": 0.5,
					"transform.positionY": 0.5,
					"transform.scaleX": 1,
					"transform.scaleY": 1,
					"transform.rotate": 0,
				},
			})),
	};
	return { ...tracks, overlay: [], main, audio: [] };
}
