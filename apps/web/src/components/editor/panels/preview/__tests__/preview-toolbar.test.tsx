import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MediaSource } from "@rimecut/api";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EditorCore } from "@/core";
import type { MediaAsset } from "@/lib/media/types";
import type { TProject } from "@/lib/project/types";
import { buildDefaultScene } from "@/lib/scenes";
import type {
	ImageElement,
	TimelineTrack,
	VideoElement,
} from "@/lib/timeline/types";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@/lib/wasm";
import { resolvePanoramaSphereSelection } from "../panorama-sphere-selection";
import { PreviewViewportProvider } from "../preview-viewport";
import { PreviewToolbar } from "../toolbar";

const editor = EditorCore.getInstance();
const restores: Array<() => void> = [];

type ViewportValue = ComponentProps<typeof PreviewViewportProvider>["value"];

const viewportFixture: ViewportValue = {
	canPan: false,
	isAtFit: true,
	isAtActualSize: false,
	isPanning: false,
	sceneHeight: 540,
	sceneLeft: 0,
	sceneTop: 0,
	sceneWidth: 960,
	zoomPercent: 50,
	canvasToOverlay: ({ canvasX, canvasY }) => ({ x: canvasX, y: canvasY }),
	fitToScreen: () => {},
	getDisplayScale: () => ({ x: 1, y: 1 }),
	handlePanPointerDown: () => false,
	handlePanPointerMove: () => false,
	handlePanPointerUp: () => false,
	getWheelInterceptor: () => null,
	registerWheelInterceptor: () => () => {},
	positionToOverlay: ({ positionX, positionY }) => ({
		x: positionX,
		y: positionY,
	}),
	panByScreenDelta: () => {},
	resetPan: () => {},
	scaleZoom: () => {},
	screenPixelsToLogicalThreshold: ({ screenPixels }) => ({
		x: screenPixels,
		y: screenPixels,
	}),
	screenToCanvas: ({ clientX, clientY }) => ({ x: clientX, y: clientY }),
	setActualSize: () => {},
	setViewportPercent: () => {},
	zoomIn: () => {},
	zoomOut: () => {},
};

function createProjectFixture(): TProject {
	const mainScene = buildDefaultScene({ name: "Main scene", isMain: true });
	const now = new Date(0);
	return {
		metadata: {
			id: "project-1",
			name: "Preview toolbar test",
			duration: ZERO_MEDIA_TIME,
			createdAt: now,
			updatedAt: now,
		},
		scenes: [mainScene],
		currentSceneId: mainScene.id,
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
			background: { type: "color", color: "#000000" },
		},
		version: 1,
	};
}

function renderToolbar({
	sphereAvailable,
	sphereOpen = false,
}: {
	sphereAvailable: boolean;
	sphereOpen?: boolean;
}): string {
	const project = createProjectFixture();
	const activeProject = spyOn(editor.project, "getActive").mockReturnValue(
		project,
	);
	const totalDuration = spyOn(
		editor.timeline,
		"getTotalDuration",
	).mockReturnValue(mediaTimeFromSeconds({ seconds: 10 }));
	const currentTime = spyOn(editor.playback, "getCurrentTime").mockReturnValue(
		ZERO_MEDIA_TIME,
	);
	const isPlaying = spyOn(editor.playback, "getIsPlaying").mockReturnValue(
		false,
	);
	restores.push(
		() => activeProject.mockRestore(),
		() => totalDuration.mockRestore(),
		() => currentTime.mockRestore(),
		() => isPlaying.mockRestore(),
	);

	return renderToStaticMarkup(
		<TooltipProvider>
			<PreviewViewportProvider value={viewportFixture}>
				<PreviewToolbar
					onToggleFullscreen={() => {}}
					sphereAvailable={sphereAvailable}
					sphereOpen={sphereOpen}
					onToggleSphere={() => {}}
				/>
			</PreviewViewportProvider>
		</TooltipProvider>,
	);
}

function createMediaSource(name: string): MediaSource {
	return {
		kind: "file",
		file: new File([Uint8Array.of(0)], name, { type: "video/mp4" }),
	};
}

function createVideoAsset({
	id,
	name = "clip.mp4",
	width = 1920,
	height = 1080,
	source = createMediaSource(name),
	panoramic,
}: {
	id: string;
	name?: string;
	width?: number;
	height?: number;
	source?: MediaSource;
	panoramic?: Record<string, unknown>;
}): MediaAsset {
	return {
		id,
		name,
		type: "video",
		size: 1,
		lastModified: 0,
		width,
		height,
		source,
		...(panoramic ? { panoramic } : {}),
	};
}

const timing = {
	startTime: ZERO_MEDIA_TIME,
	duration: mediaTimeFromSeconds({ seconds: 5 }),
	trimStart: ZERO_MEDIA_TIME,
	trimEnd: ZERO_MEDIA_TIME,
};

const mainTrack: TimelineTrack = {
	id: "track-main",
	name: "Main",
	type: "video",
	muted: false,
	hidden: false,
	elements: [],
};

afterEach(() => {
	for (const restore of restores.splice(0).reverse()) restore();
});

describe("PreviewToolbar panorama sphere visibility", () => {
	test("omits the panorama sphere icon button when the clip is ineligible", () => {
		const html = renderToolbar({ sphereAvailable: false });
		expect(html).not.toContain('data-testid="preview-panorama-sphere"');
		expect(html).toContain('data-testid="preview-scope-monitor"');
		expect(html).toContain('data-testid="preview-play-pause"');
	});

	test("renders an enabled panorama sphere icon button when eligible", () => {
		const closedHtml = renderToolbar({
			sphereAvailable: true,
			sphereOpen: false,
		});
		expect(closedHtml).toContain('data-testid="preview-panorama-sphere"');
		const buttonMatch = closedHtml.match(
			/<button[^>]*data-testid="preview-panorama-sphere"[^>]*>/,
		);
		expect(buttonMatch).not.toBeNull();
		expect(buttonMatch?.[0]).not.toContain(" disabled=");
		expect(buttonMatch?.[0]).toContain('aria-pressed="false"');

		const openHtml = renderToolbar({
			sphereAvailable: true,
			sphereOpen: true,
		});
		expect(openHtml).toContain('aria-pressed="true"');
	});
});

describe("resolvePanoramaSphereSelection", () => {
	const videoClip: VideoElement = {
		...timing,
		id: "clip-1",
		name: "clip.mp4",
		type: "video",
		mediaId: "asset-1",
		params: {},
	};

	const imageClip: ImageElement = {
		...timing,
		id: "img-1",
		name: "still.png",
		type: "image",
		mediaId: "asset-1",
		params: {},
	};

	test("keeps sphere unavailable without a single non-transition video selection", () => {
		const fisheyeAsset = createVideoAsset({
			id: "asset-1",
			name: "clip.insv",
			panoramic: {
				projection: "fisheye",
				needsStitching: true,
			},
		});

		expect(
			resolvePanoramaSphereSelection({
				projectId: "proj-1",
				sceneId: "scene-1",
				selectedElements: [],
				selectedTransition: null,
				resolveSelectedClip: () => ({ track: mainTrack, element: videoClip }),
				mediaAssets: [fisheyeAsset],
				verifiedErp: undefined,
			}).sphereSelectionKey,
		).toBeNull();

		expect(
			resolvePanoramaSphereSelection({
				projectId: "proj-1",
				sceneId: "scene-1",
				selectedElements: [
					{ trackId: mainTrack.id, elementId: "clip-1" },
					{ trackId: mainTrack.id, elementId: "clip-2" },
				],
				selectedTransition: null,
				resolveSelectedClip: () => ({ track: mainTrack, element: videoClip }),
				mediaAssets: [fisheyeAsset],
				verifiedErp: undefined,
			}).sphereSelectionKey,
		).toBeNull();

		expect(
			resolvePanoramaSphereSelection({
				projectId: "proj-1",
				sceneId: "scene-1",
				selectedElements: [{ trackId: mainTrack.id, elementId: "clip-1" }],
				selectedTransition: {
					trackId: mainTrack.id,
					transitionId: "transition-1",
				},
				resolveSelectedClip: () => ({ track: mainTrack, element: videoClip }),
				mediaAssets: [fisheyeAsset],
				verifiedErp: undefined,
			}).sphereSelectionKey,
		).toBeNull();

		expect(
			resolvePanoramaSphereSelection({
				projectId: "proj-1",
				sceneId: "scene-1",
				selectedElements: [{ trackId: mainTrack.id, elementId: "img-1" }],
				selectedTransition: null,
				resolveSelectedClip: () => ({ track: mainTrack, element: imageClip }),
				mediaAssets: [fisheyeAsset],
				verifiedErp: undefined,
			}).sphereSelectionKey,
		).toBeNull();
	});

	test("keeps sphere unavailable for ordinary video and unverified 2:1 video", () => {
		const ordinaryVideo = createVideoAsset({
			id: "asset-1",
			width: 1920,
			height: 1080,
		});
		expect(
			resolvePanoramaSphereSelection({
				projectId: "proj-1",
				sceneId: "scene-1",
				selectedElements: [{ trackId: mainTrack.id, elementId: "clip-1" }],
				selectedTransition: null,
				resolveSelectedClip: () => ({ track: mainTrack, element: videoClip }),
				mediaAssets: [ordinaryVideo],
				verifiedErp: undefined,
			}).sphereSelectionKey,
		).toBeNull();

		const untaggedErpCandidate = createVideoAsset({
			id: "asset-1",
			width: 3840,
			height: 1920,
			panoramic: {
				projection: "equirectangular",
			},
		});
		const unverified = resolvePanoramaSphereSelection({
			projectId: "proj-1",
			sceneId: "scene-1",
			selectedElements: [{ trackId: mainTrack.id, elementId: "clip-1" }],
			selectedTransition: null,
			resolveSelectedClip: () => ({ track: mainTrack, element: videoClip }),
			mediaAssets: [untaggedErpCandidate],
			verifiedErp: undefined,
		});
		expect(unverified.erpSource).toBe(untaggedErpCandidate.source);
		expect(unverified.sphereAsset).toBeUndefined();
		expect(unverified.sphereSelectionKey).toBeNull();
	});

	test("enables sphere for recognized fisheye and verified equirectangular clips", () => {
		const fisheyeAsset = createVideoAsset({
			id: "asset-1",
			name: "clip.osv",
			panoramic: {
				projection: "fisheye",
				needsStitching: true,
			},
		});
		const fisheye = resolvePanoramaSphereSelection({
			projectId: "proj-1",
			sceneId: "scene-1",
			selectedElements: [{ trackId: mainTrack.id, elementId: "clip-1" }],
			selectedTransition: null,
			resolveSelectedClip: () => ({ track: mainTrack, element: videoClip }),
			mediaAssets: [fisheyeAsset],
			verifiedErp: undefined,
		});
		expect(fisheye.sphereAsset).toBe(fisheyeAsset);
		expect(fisheye.sphereSelectionKey).toBe(
			JSON.stringify(["proj-1", "scene-1", "track-main", "clip-1", "asset-1"]),
		);

		const erpSource = createMediaSource("verified-erp.mp4");
		const erpAsset = createVideoAsset({
			id: "asset-1",
			width: 3840,
			height: 1920,
			source: erpSource,
			panoramic: {
				projection: "equirectangular",
			},
		});
		const verifiedErp = resolvePanoramaSphereSelection({
			projectId: "proj-1",
			sceneId: "scene-1",
			selectedElements: [{ trackId: mainTrack.id, elementId: "clip-1" }],
			selectedTransition: null,
			resolveSelectedClip: () => ({ track: mainTrack, element: videoClip }),
			mediaAssets: [erpAsset],
			verifiedErp: erpSource,
		});
		expect(verifiedErp.sphereAsset).toBe(erpAsset);
		expect(verifiedErp.sphereSelectionKey).toBe(
			JSON.stringify(["proj-1", "scene-1", "track-main", "clip-1", "asset-1"]),
		);
	});
});
