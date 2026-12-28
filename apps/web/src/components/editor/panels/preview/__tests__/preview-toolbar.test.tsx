import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MediaSource } from "@rimecut/api";
import * as panorama from "@rimecut/plugin-panorama/runtime";
import { AudioMeterPanel } from "@/components/editor/panels/timeline/audio-meter-panel";
import {
	computeDockedPanoramaSphereLayout,
	PanoramaSpherePanel,
} from "@/components/editor/panels/timeline/panorama-sphere-panel";
import { TimelineToolbarRightSection } from "@/components/editor/panels/timeline/timeline-toolbar";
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
import {
	PanoramaCameraControlsProvider,
	usePanoramaCameraControls,
} from "../panorama-handles";
import {
	PanoramaSphereContext,
	type PanoramaSphereState,
} from "../panorama-sphere-context";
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
			name: "Panorama sphere docked test",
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

function mockEditorState() {
	const project = createProjectFixture();
	const mainScene = project.scenes[0];
	const activeProject = spyOn(editor.project, "getActive").mockReturnValue(
		project,
	);
	const activeProjectOrNull = spyOn(
		editor.project,
		"getActiveOrNull",
	).mockReturnValue(project);
	const activeScene = spyOn(editor.scenes, "getActiveScene").mockReturnValue(
		mainScene,
	);
	const activeSceneOrNull = spyOn(
		editor.scenes,
		"getActiveSceneOrNull",
	).mockReturnValue(mainScene);
	const getScenes = spyOn(editor.scenes, "getScenes").mockReturnValue([
		mainScene,
	]);
	const getOrderedScenes = spyOn(
		editor.scenes,
		"getOrderedScenes",
	).mockReturnValue([mainScene]);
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
		() => activeProjectOrNull.mockRestore(),
		() => activeScene.mockRestore(),
		() => activeSceneOrNull.mockRestore(),
		() => getScenes.mockRestore(),
		() => getOrderedScenes.mockRestore(),
		() => totalDuration.mockRestore(),
		() => currentTime.mockRestore(),
		() => isPlaying.mockRestore(),
	);
	return currentTime;
}

function createSphereState({
	sphereAvailable,
	sphereOpen = false,
}: {
	sphereAvailable: boolean;
	sphereOpen?: boolean;
}): PanoramaSphereState {
	return {
		sphereAvailable,
		sphereOpen,
		sphereSelectionKey: sphereAvailable ? "selection-1" : null,
		selectedClip: undefined,
		sphereAsset: undefined,
		toggleSphere: () => {},
		closeSphere: () => {},
	};
}

function renderPreviewToolbar(): string {
	mockEditorState();
	return renderToStaticMarkup(
		<TooltipProvider>
			<PreviewViewportProvider value={viewportFixture}>
				<PreviewToolbar onToggleFullscreen={() => {}} />
			</PreviewViewportProvider>
		</TooltipProvider>,
	);
}

function renderTimelineToolbar({
	sphereAvailable,
	sphereOpen = false,
}: {
	sphereAvailable: boolean;
	sphereOpen?: boolean;
}): string {
	mockEditorState();
	return renderToStaticMarkup(
		<PanoramaSphereContext.Provider
			value={createSphereState({ sphereAvailable, sphereOpen })}
		>
			<TooltipProvider>
				<TimelineToolbarRightSection
					zoomLevel={1}
					minZoom={0.25}
					onZoomChange={() => {}}
					onZoom={() => {}}
				/>
			</TooltipProvider>
		</PanoramaSphereContext.Provider>,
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

describe("Panorama sphere toolbar toggle placement and auto-hide", () => {
	test("removes the panorama sphere button from PreviewToolbar", () => {
		const html = renderPreviewToolbar();
		expect(html).not.toContain("panorama-sphere");
		expect(html).toContain('data-testid="preview-scope-monitor"');
		expect(html).toContain('data-testid="preview-play-pause"');
	});

	test("omits the timeline toolbar panorama sphere button when the clip is ineligible", () => {
		const html = renderTimelineToolbar({ sphereAvailable: false });
		expect(html).not.toContain('data-testid="timeline-panorama-sphere"');
	});

	test("renders an enabled panorama sphere toggle as the rightmost button in TimelineToolbar when eligible", () => {
		const closedHtml = renderTimelineToolbar({
			sphereAvailable: true,
			sphereOpen: false,
		});
		const sphereIndex = closedHtml.indexOf(
			'data-testid="timeline-panorama-sphere"',
		);
		const zoomInIndex = closedHtml.lastIndexOf("timeline.zoom_in");
		expect(sphereIndex).toBeGreaterThan(zoomInIndex);
		expect(closedHtml.slice(sphereIndex)).not.toContain("<button");

		const buttonMatch = closedHtml.match(
			/<button[^>]*data-testid="timeline-panorama-sphere"[^>]*>/,
		);
		expect(buttonMatch).not.toBeNull();
		expect(buttonMatch?.[0]).not.toContain(" disabled=");
		expect(buttonMatch?.[0]).toContain('aria-pressed="false"');

		const openHtml = renderTimelineToolbar({
			sphereAvailable: true,
			sphereOpen: true,
		});
		expect(openHtml).toContain('aria-pressed="true"');
	});
});

test("a paused panorama gesture captures the exact playhead after a same-frame advance", async () => {
	const clock = mockEditorState();
	const clip: VideoElement = {
		...timing,
		startTime: mediaTimeFromSeconds({ seconds: 10 }),
		id: "panorama",
		name: "clip.mp4",
		mediaId: "asset",
		type: "video",
		params: {},
	};
	const selection = spyOn(
		editor.selection,
		"getSelectedElements",
	).mockReturnValue([{ trackId: mainTrack.id, elementId: clip.id }]);
	const track = spyOn(editor.timeline, "getTrackById").mockReturnValue({
		...mainTrack,
		elements: [clip],
	});
	const assets = spyOn(editor.media, "getAssets").mockReturnValue([
		createVideoAsset({ id: clip.mediaId }),
	]);
	const adapter = spyOn(panorama, "resolvePanoramaViewAdapter").mockReturnValue(
		{
			panDirection: 1,
			preView: [1, 0, 0, 0, 1, 0, 0, 0, 1],
		},
	);
	const commit = spyOn(editor.timeline, "commitPanoramaView").mockResolvedValue(
		{ status: "noop", reason: "no-change" },
	);
	restores.push(
		() => selection.mockRestore(),
		() => track.mockRestore(),
		() => assets.mockRestore(),
		() => adapter.mockRestore(),
		() => commit.mockRestore(),
	);

	let resetPose: (() => void) | undefined;
	function Probe() {
		resetPose = usePanoramaCameraControls().resetPose;
		return null;
	}
	clock.mockReturnValue(mediaTimeFromSeconds({ seconds: 12.81 }));
	renderToStaticMarkup(
		<PanoramaCameraControlsProvider enabled>
			<Probe />
		</PanoramaCameraControlsProvider>,
	);
	// Both times fall in frame 384 at 30 fps. No onUpdate or seek is emitted.
	clock.mockReturnValue(mediaTimeFromSeconds({ seconds: 12.827 }));
	resetPose?.();
	await Promise.resolve();
	expect(commit.mock.calls[0]?.[0].localTime).toBe(339240);
});

describe("Docked PanoramaSpherePanel beside AudioMeterPanel", () => {
	test("docks directly to the right of AudioMeterPanel without floating move or resize controls", () => {
		mockEditorState();
		const asset = createVideoAsset({
			id: "asset-1",
			name: "clip.osv",
			panoramic: {
				projection: "fisheye",
				needsStitching: true,
			},
		});
		const html = renderToStaticMarkup(
			<PanoramaCameraControlsProvider enabled={true}>
				<div className="flex min-h-0 flex-1 overflow-hidden">
					<AudioMeterPanel />
					<PanoramaSpherePanel
						trackId={mainTrack.id}
						elementId="clip-1"
						mediaAsset={asset}
					/>
				</div>
			</PanoramaCameraControlsProvider>,
		);

		const audioIndex = html.indexOf("audioMeter.label");
		const spherePanelIndex = html.indexOf(
			'data-testid="panorama-sphere-panel"',
		);
		expect(audioIndex).toBeGreaterThan(-1);
		expect(spherePanelIndex).toBeGreaterThan(audioIndex);
		expect(html).toContain('data-testid="panorama-sphere-reset"');
		expect(html).not.toContain('data-testid="panorama-sphere-move"');
		expect(html).not.toContain('data-testid="panorama-sphere-resize"');
		expect(html).not.toContain('data-testid="panorama-sphere-close"');
	});

	test("scales the square sphere stage with main-window and timeline container changes", () => {
		const standard = computeDockedPanoramaSphereLayout({
			rowWidth: 1200,
			rowHeight: 220,
			headerHeight: 22,
		});
		expect(standard).toEqual({ sphereSize: 190, panelWidth: 198 });

		const tallerTimeline = computeDockedPanoramaSphereLayout({
			rowWidth: 1200,
			rowHeight: 340,
			headerHeight: 22,
		});
		expect(tallerTimeline.sphereSize).toBeGreaterThan(standard.sphereSize);
		expect(tallerTimeline.panelWidth).toBe(tallerTimeline.sphereSize + 8);

		const shorterTimeline = computeDockedPanoramaSphereLayout({
			rowWidth: 1200,
			rowHeight: 130,
			headerHeight: 22,
		});
		expect(shorterTimeline.sphereSize).toBeLessThan(standard.sphereSize);
		expect(shorterTimeline).toEqual({ sphereSize: 100, panelWidth: 108 });

		const narrowViewport = computeDockedPanoramaSphereLayout({
			rowWidth: 400,
			rowHeight: 300,
			headerHeight: 22,
		});
		expect(narrowViewport).toEqual({ sphereSize: 132, panelWidth: 140 });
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
