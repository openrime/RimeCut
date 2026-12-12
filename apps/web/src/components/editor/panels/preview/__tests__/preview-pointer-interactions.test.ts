import { describe, expect, test } from "bun:test";
import type { PointerEvent as ReactPointerEvent } from "react";

import {
	PreviewInteractionController,
	type PreviewInteractionDeps,
	type TimelinePreviewUpdate as PreviewTimelineUpdate,
} from "@/lib/preview/controllers/preview-interaction-controller";
import {
	TransformHandleController,
	type TransformHandleDeps,
	type TimelinePreviewUpdate as TransformTimelineUpdate,
} from "@/lib/preview/controllers/transform-handle-controller";
import type { MediaAsset } from "@/lib/media/types";
import type { ElementRef, ImageElement, SceneTracks } from "@/lib/timeline";
import { mediaTime, ZERO_MEDIA_TIME } from "@/lib/wasm";

type PointerOptions = Readonly<{
	clientX: number;
	clientY: number;
	pointerId: number;
	pointerType?: "mouse" | "touch";
	isPrimary?: boolean;
	button?: number;
	type?: string;
}>;

function createCaptureTarget() {
	const capturedPointers = new Set<number>();
	const target = {
		setPointerCapture(pointerId: number) {
			capturedPointers.add(pointerId);
		},
		hasPointerCapture(pointerId: number) {
			return capturedPointers.has(pointerId);
		},
		releasePointerCapture(pointerId: number) {
			capturedPointers.delete(pointerId);
		},
	} as HTMLElement;
	return { target, capturedPointers };
}

function pointerEvent(
	target: HTMLElement,
	{
		clientX,
		clientY,
		pointerId,
		pointerType = "touch",
		isPrimary = true,
		button = 0,
		type = "pointermove",
	}: PointerOptions,
): ReactPointerEvent {
	return {
		button,
		clientX,
		clientY,
		currentTarget: target,
		isPrimary,
		pointerId,
		pointerType,
		stopPropagation() {},
		type,
	} as unknown as ReactPointerEvent;
}

function createSceneFixture() {
	const element: ImageElement = {
		id: "image-1",
		type: "image",
		name: "Image 1",
		startTime: ZERO_MEDIA_TIME,
		duration: mediaTime({ ticks: 100 }),
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		mediaId: "media-1",
		params: {
			"transform.positionX": 0,
			"transform.positionY": 0,
			"transform.scaleX": 1,
			"transform.scaleY": 1,
			"transform.rotate": 0,
		},
	};
	const tracks: SceneTracks = {
		overlay: [],
		main: {
			id: "main-track",
			type: "video",
			name: "Main",
			muted: false,
			hidden: false,
			elements: [element],
		},
		audio: [],
	};
	const mediaAsset = {
		id: "media-1",
		name: "Image 1",
		type: "image",
		size: 1,
		lastModified: 0,
		width: 100,
		height: 100,
		source: {
			kind: "file",
			file: new File([Uint8Array.of(0)], "image.png", { type: "image/png" }),
		},
	} satisfies MediaAsset;
	return { element, mediaAsset, tracks };
}

function createPreviewHarness({
	textEditingEnabled = true,
	isDefaultMode = true,
}: {
	textEditingEnabled?: boolean;
	isDefaultMode?: boolean;
} = {}) {
	const scene = createSceneFixture();
	let selected: readonly ElementRef[] = [];
	const previewUpdates: Array<readonly PreviewTimelineUpdate[]> = [];
	let commits = 0;
	let discards = 0;
	let clears = 0;
	let screenToCanvasCalls = 0;
	const deps: PreviewInteractionDeps = {
		viewport: {
			screenToCanvas: ({ clientX, clientY }) => {
				screenToCanvasCalls += 1;
				return { x: clientX, y: clientY };
			},
			screenPixelsToLogicalThreshold: ({ screenPixels }) => ({
				x: screenPixels,
				y: screenPixels,
			}),
		},
		input: { isShiftHeld: () => true },
		scene: {
			getTracks: () => scene.tracks,
			getCurrentTime: () => ZERO_MEDIA_TIME,
			getMediaAssets: () => [scene.mediaAsset],
			getCanvasSize: () => ({ width: 1000, height: 500 }),
		},
		selection: {
			getSelected: () => selected,
			setSelected: (elements) => {
				selected = elements;
			},
			clearSelection: () => {
				selected = [];
				clears += 1;
			},
		},
		timeline: {
			getElementsWithTracks: ({ elements }) =>
				elements
					.filter(({ elementId }) => elementId === scene.element.id)
					.map(() => ({ track: scene.tracks.main, element: scene.element })),
			previewElements: (updates) => previewUpdates.push([...updates]),
			commitPreview: () => {
				commits += 1;
			},
			discardPreview: () => {
				discards += 1;
			},
		},
		playback: {
			getIsPlaying: () => false,
			subscribe: () => () => {},
		},
		preview: {
			isDefaultMode: () => isDefaultMode,
			isTextEditingEnabled: () => textEditingEnabled,
		},
	};
	const controller = new PreviewInteractionController({
		depsRef: { current: deps },
	});
	return {
		controller,
		previewUpdates,
		get screenToCanvasCalls() {
			return screenToCanvasCalls;
		},
		get selected() {
			return selected;
		},
		get commits() {
			return commits;
		},
		get discards() {
			return discards;
		},
		get clears() {
			return clears;
		},
	};
}

function createTransformHarness() {
	const scene = createSceneFixture();
	const selected: readonly ElementRef[] = [
		{ trackId: scene.tracks.main.id, elementId: scene.element.id },
	];
	const previewUpdates: Array<readonly TransformTimelineUpdate[]> = [];
	let commits = 0;
	let discards = 0;
	const deps: TransformHandleDeps = {
		viewport: {
			screenToCanvas: ({ clientX, clientY }) => ({ x: clientX, y: clientY }),
			screenPixelsToLogicalThreshold: ({ screenPixels }) => ({
				x: screenPixels,
				y: screenPixels,
			}),
		},
		input: { isShiftHeld: () => true },
		scene: {
			getSelectedElements: () => selected,
			getTracks: () => scene.tracks,
			getCurrentTime: () => ZERO_MEDIA_TIME,
			getMediaAssets: () => [scene.mediaAsset],
			getCanvasSize: () => ({ width: 1000, height: 500 }),
		},
		timeline: {
			previewElements: (updates) => previewUpdates.push(updates),
			commitPreview: () => {
				commits += 1;
			},
			discardPreview: () => {
				discards += 1;
			},
		},
		preview: {},
	};
	const controller = new TransformHandleController({
		depsRef: { current: deps },
	});
	return {
		controller,
		previewUpdates,
		get commits() {
			return commits;
		},
		get discards() {
			return discards;
		},
	};
}

test("does not hit-test text when the active tab disallows text editing", () => {
	const harness = createPreviewHarness({ textEditingEnabled: false });
	harness.controller.onDoubleClick({ clientX: 500, clientY: 250 } as never);
	expect(harness.screenToCanvasCalls).toBe(0);
});

test("allows text hit-testing outside transform mode when explicitly enabled", () => {
	const harness = createPreviewHarness({
		textEditingEnabled: true,
		isDefaultMode: false,
	});
	harness.controller.onDoubleClick({ clientX: 500, clientY: 250 } as never);
	expect(harness.screenToCanvasCalls).toBe(1);
});

describe("preview pointer interactions", () => {
	test("keeps desktop pointer selection behavior", () => {
		const harness = createPreviewHarness();
		const { target, capturedPointers } = createCaptureTarget();
		const mouse = pointerEvent(target, {
			clientX: 500,
			clientY: 250,
			pointerId: 1,
			pointerType: "mouse",
		});

		harness.controller.onPointerDown(mouse);
		harness.controller.onPointerUp(mouse);

		expect(harness.selected).toEqual([
			{ trackId: "main-track", elementId: "image-1" },
		]);
		expect(harness.commits).toBe(0);
		expect(capturedPointers.size).toBe(0);
	});

	test("selects and drags with a touch pointer through scene coordinates", () => {
		const harness = createPreviewHarness();
		const { target } = createCaptureTarget();
		const down = pointerEvent(target, {
			clientX: 500,
			clientY: 250,
			pointerId: 7,
		});
		const move = pointerEvent(target, {
			clientX: 600,
			clientY: 300,
			pointerId: 7,
		});

		harness.controller.onPointerDown(down);
		harness.controller.onPointerMove(move);
		harness.controller.onPointerUp(move);

		expect(harness.selected).toEqual([
			{ trackId: "main-track", elementId: "image-1" },
		]);
		expect(harness.previewUpdates).toHaveLength(1);
		expect(
			harness.previewUpdates[0][0].updates.params?.["transform.positionX"],
		).toBe(100);
		expect(
			harness.previewUpdates[0][0].updates.params?.["transform.positionY"],
		).toBe(50);
		expect(harness.commits).toBe(1);
		expect(harness.discards).toBe(0);
	});

	test("ignores non-owner events and cancels when a second touch starts", () => {
		const harness = createPreviewHarness();
		const { target } = createCaptureTarget();
		const owner = pointerEvent(target, {
			clientX: 500,
			clientY: 250,
			pointerId: 11,
		});
		const other = pointerEvent(target, {
			clientX: 700,
			clientY: 350,
			pointerId: 12,
			isPrimary: false,
		});

		harness.controller.onPointerDown(owner);
		harness.controller.onPointerMove(other);
		harness.controller.onPointerUp(other);
		expect(harness.previewUpdates).toHaveLength(0);
		expect(harness.commits).toBe(0);

		harness.controller.onPointerMove(
			pointerEvent(target, {
				clientX: 600,
				clientY: 300,
				pointerId: 11,
			}),
		);
		expect(harness.previewUpdates).toHaveLength(1);

		harness.controller.onPointerDown(other);
		harness.controller.onPointerUp(owner);
		expect(harness.discards).toBe(1);
		expect(harness.commits).toBe(0);
	});

	test("pointer cancellation discards a touch drag instead of committing it", () => {
		const harness = createPreviewHarness();
		const { target } = createCaptureTarget();
		const down = pointerEvent(target, {
			clientX: 500,
			clientY: 250,
			pointerId: 15,
		});
		const move = pointerEvent(target, {
			clientX: 620,
			clientY: 320,
			pointerId: 15,
		});

		harness.controller.onPointerDown(down);
		harness.controller.onPointerMove(move);
		harness.controller.onPointerCancel(move);
		harness.controller.onPointerUp(move);

		expect(harness.previewUpdates).toHaveLength(1);
		expect(harness.discards).toBe(1);
		expect(harness.commits).toBe(0);
	});
});

describe("transform handle touch interactions", () => {
	test("resizes from a touch pointer and commits only the owning pointer", () => {
		const harness = createTransformHarness();
		const { target } = createCaptureTarget();
		const down = pointerEvent(target, {
			clientX: 750,
			clientY: 250,
			pointerId: 21,
		});
		const other = pointerEvent(target, {
			clientX: 900,
			clientY: 250,
			pointerId: 22,
			isPrimary: false,
		});
		const move = pointerEvent(target, {
			clientX: 850,
			clientY: 250,
			pointerId: 21,
		});

		harness.controller.onEdgePointerDown({ event: down, edge: "right" });
		harness.controller.onPointerMove({ event: other });
		harness.controller.onPointerUp({ event: other });
		expect(harness.previewUpdates).toHaveLength(0);

		harness.controller.onPointerMove({ event: move });
		harness.controller.onPointerUp({ event: move });
		expect(harness.previewUpdates).toHaveLength(1);
		expect(
			harness.previewUpdates[0][0].updates.params?.["transform.scaleX"],
		).toBeCloseTo(1.4, 10);
		expect(harness.commits).toBe(1);
		expect(harness.discards).toBe(0);
	});

	test("multi-touch and pointer cancellation cannot commit a stale resize", () => {
		const harness = createTransformHarness();
		const { target } = createCaptureTarget();
		const owner = pointerEvent(target, {
			clientX: 750,
			clientY: 250,
			pointerId: 31,
		});
		const move = pointerEvent(target, {
			clientX: 850,
			clientY: 250,
			pointerId: 31,
		});
		const secondTouch = pointerEvent(target, {
			clientX: 760,
			clientY: 260,
			pointerId: 32,
			isPrimary: false,
		});

		harness.controller.onEdgePointerDown({ event: owner, edge: "right" });
		harness.controller.onPointerMove({ event: move });
		harness.controller.onEdgePointerDown({
			event: secondTouch,
			edge: "right",
		});
		harness.controller.onPointerUp({ event: owner });
		expect(harness.discards).toBe(1);
		expect(harness.commits).toBe(0);

		const nextOwner = pointerEvent(target, {
			clientX: 750,
			clientY: 250,
			pointerId: 33,
		});
		harness.controller.onEdgePointerDown({ event: nextOwner, edge: "right" });
		harness.controller.onPointerMove({
			event: pointerEvent(target, {
				clientX: 825,
				clientY: 250,
				pointerId: 33,
			}),
		});
		harness.controller.onPointerCancel({ event: nextOwner });
		harness.controller.onPointerUp({ event: nextOwner });
		expect(harness.discards).toBe(2);
		expect(harness.commits).toBe(0);
	});
});
