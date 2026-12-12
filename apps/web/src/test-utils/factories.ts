import type { Effect } from "@/lib/effects/types";
import type {
	AudioTrack,
	GraphicTrack,
	OverlayTrack,
	SceneTracks,
	TScene,
	TextElement,
	TextTrack,
	VideoElement,
	VideoTrack,
} from "@/lib/timeline/types";
import type { MediaTime } from "@/lib/wasm";
import type { UploadAudioElement } from "@/lib/timeline/types";

const TPS = 120_000;

export function mt(seconds: number): MediaTime {
	return Math.round(seconds * TPS) as unknown as MediaTime;
}

export function ticks(n: number): MediaTime {
	return n as unknown as MediaTime;
}

export const ZERO = ticks(0);

let counter = 0;
function nextId(prefix = "test"): string {
	return `${prefix}-${++counter}-${crypto.randomUUID().slice(0, 8)}`;
}

export function videoElement(
	overrides?: Partial<VideoElement>,
): VideoElement {
	return {
		id: nextId("vid"),
		type: "video",
		name: "Video",
		mediaId: nextId("media"),
		startTime: ZERO,
		duration: mt(5),
		trimStart: ZERO,
		trimEnd: ZERO,
		params: {},
		...overrides,
	};
}

export function textElement(
	overrides?: Partial<TextElement>,
): TextElement {
	return {
		id: nextId("txt"),
		type: "text",
		name: "Text",
		startTime: ZERO,
		duration: mt(3),
		trimStart: ZERO,
		trimEnd: ZERO,
		params: { content: "Hello", fontSize: 48 },
		...overrides,
	};
}

export function audioElement(
	overrides?: Partial<UploadAudioElement>,
): UploadAudioElement {
	return {
		id: nextId("aud"),
		type: "audio",
		sourceType: "upload",
		name: "Audio",
		mediaId: nextId("media"),
		startTime: ZERO,
		duration: mt(10),
		trimStart: ZERO,
		trimEnd: ZERO,
		params: {},
		...overrides,
	};
}

export function effect(overrides?: Partial<Effect>): Effect {
	return {
		id: nextId("fx"),
		type: "blur",
		params: { intensity: 0.5 },
		enabled: true,
		...overrides,
	};
}

export function videoTrack(
	overrides?: Partial<VideoTrack>,
): VideoTrack {
	return {
		id: nextId("vtrack"),
		type: "video",
		name: "Video Track",
		elements: [],
		muted: false,
		hidden: false,
		...overrides,
	};
}

export function textTrack(
	overrides?: Partial<TextTrack>,
): TextTrack {
	return {
		id: nextId("ttrack"),
		type: "text",
		name: "Text Track",
		elements: [],
		hidden: false,
		...overrides,
	};
}

export function audioTrack(
	overrides?: Partial<AudioTrack>,
): AudioTrack {
	return {
		id: nextId("atrack"),
		type: "audio",
		name: "Audio Track",
		elements: [],
		muted: false,
		...overrides,
	};
}

export function graphicTrack(
	overrides?: Partial<GraphicTrack>,
): GraphicTrack {
	return {
		id: nextId("gtrack"),
		type: "graphic",
		name: "Graphic Track",
		elements: [],
		hidden: false,
		...overrides,
	};
}

export function scene(overrides?: Partial<TScene>): TScene {
	return {
		id: nextId("scene"),
		name: "Test Scene",
		isMain: true,
		order: 0,
		tracks: {
			overlay: [] as OverlayTrack[],
			main: videoTrack({ id: "track-main", name: "Main Track" }),
			audio: [],
		},
		bookmarks: [],
		createdAt: new Date("2025-01-01"),
		updatedAt: new Date("2025-01-01"),
		...overrides,
	};
}

export function sceneWithTracks(opts: {
	mainElements?: VideoElement[];
	overlayTracks?: OverlayTrack[];
	audioTracks?: AudioTrack[];
	overrides?: Partial<TScene>;
}): TScene {
	const tracks: SceneTracks = {
		overlay: opts.overlayTracks ?? [],
		main: videoTrack({
			id: "track-main",
			name: "Main Track",
			elements: opts.mainElements ?? [],
		}),
		audio: opts.audioTracks ?? [],
	};
	return scene({ tracks, ...opts.overrides });
}
