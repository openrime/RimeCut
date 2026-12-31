import { expect, test } from "bun:test";
import {
	hasWorkerIncompatibleVisuals,
	resolvePreviewSurfaceMode,
	shouldUseLegacyPreviewRenderer,
	shouldUseWorkerPreviewForScene,
} from "./render-routing";

test("keeps legacy preview rendering only for explicit degraded mode", () => {
	expect(
		shouldUseLegacyPreviewRenderer({ hasSession: false, isDegraded: true }),
	).toBe(true);
	expect(
		shouldUseLegacyPreviewRenderer({ hasSession: false, isDegraded: false }),
	).toBe(false);
	expect(
		shouldUseLegacyPreviewRenderer({ hasSession: true, isDegraded: false }),
	).toBe(false);
});

test("keeps scenes with sticker visuals on the main-thread preview", () => {
	expect(
		shouldUseWorkerPreviewForScene({
			isWorkerSurfaceSession: true,
			decodeBackend: "web",
			hasWorkerIncompatibleVisuals: true,
		}),
	).toBe(false);
});

test("sticker scenes stay on the Worker preview surface", () => {
	// The worker path consumes pre-rasterized PNG siblings
	// (generate-sticker-pngs.mjs) because createImageBitmap cannot
	// decode SVG blobs on Chromium/WebView2.
	expect(
		hasWorkerIncompatibleVisuals([
			{ type: "video", elements: [{ type: "sticker" }] },
		]),
	).toBe(false);
});

test("routes PNG and Cube LUT video effects through the Worker", () => {
	for (const params of [
		{ lutFormat: "png-2d", lutFile: "/effects/luts/test.png" },
		{ lutFormat: "cube-3d", lutAssetId: "lut-project-asset" },
	]) {
		const lutEffect = { type: "effect-lut", params };
		expect(
			hasWorkerIncompatibleVisuals([
				{
					type: "video",
					elements: [
						{
							type: "video",
							effects: [lutEffect],
						},
					],
				},
			]),
		).toBe(false);
	}
	expect(
		hasWorkerIncompatibleVisuals([
			{
				type: "video",
				elements: [{ type: "effect", effectType: "effect-lut" }],
			},
		]),
	).toBe(false);
});

test("routes pano clips by the placement of the provider serving their mode", () => {
	// Placement is a provider declaration, not a mode name: the same mode may
	// be Worker-capable in one build and main-thread only in another.
	const workerOnlyDirect = {
		panoramaSupportsWorkerPreview: (mode: string) => mode === "direct",
	};
	const track = (mode: string) => [
		{
			type: "video",
			elements: [{ type: "video", params: { "panorama.stitchMode": mode } }],
		},
	];
	expect(
		hasWorkerIncompatibleVisuals(track("nn-features"), workerOnlyDirect),
	).toBe(true);
	expect(
		hasWorkerIncompatibleVisuals(track("custom-mode"), workerOnlyDirect),
	).toBe(true);
	expect(hasWorkerIncompatibleVisuals(track("direct"), workerOnlyDirect)).toBe(
		false,
	);

	expect(
		hasWorkerIncompatibleVisuals(track("nn-features"), {
			panoramaSupportsWorkerPreview: () => true,
		}),
	).toBe(false);

	// No declaration at all: conservative main-thread placement.
	expect(
		hasWorkerIncompatibleVisuals(track("nn-features"), {
			panoramaSupportsWorkerPreview: () => false,
		}),
	).toBe(true);

	// An element without a stitch mode renders the content default (`direct`),
	// which the Worker panorama path has always served.
	expect(
		hasWorkerIncompatibleVisuals(
			[
				{
					type: "video",
					elements: [{ type: "video", params: {} }],
				},
			],
			{
				panoramaSupportsWorkerPreview: () => false,
			},
		),
	).toBe(false);
});
test("routes causal gyro modes by active provider Worker compatibility", () => {
	for (const mode of ["online", "semi-online"] as const) {
		const tracks = [
			{
				type: "video",
				elements: [
					{
						type: "video",
						params: { "gyro.enabled": true, "gyro.mode": mode },
					},
				],
			},
		];
		expect(
			hasWorkerIncompatibleVisuals(tracks, {
				stabilizerSupportsWorkerPreview: () => true,
			}),
		).toBe(false);
		expect(
			hasWorkerIncompatibleVisuals(tracks, {
				stabilizerSupportsWorkerPreview: () => false,
			}),
		).toBe(true);
	}
});

test("transitions the preview surface back to main thread for a main-only feature-point provider", () => {
	const route = (stitchMode: "direct" | "nn-features") =>
		shouldUseWorkerPreviewForScene({
			isWorkerSurfaceSession: true,
			decodeBackend: "web",
			hasWorkerIncompatibleVisuals: hasWorkerIncompatibleVisuals(
				[
					{
						type: "video",
						elements: [
							{ type: "video", params: { "panorama.stitchMode": stitchMode } },
						],
					},
				],
				{
					panoramaSupportsWorkerPreview: (mode) => mode === "direct",
				},
			),
		});

	// Direct remains on the Worker surface; selecting Adaptive detaches that
	// surface so the main-thread provider can contribute its backend descriptor.
	expect(route("direct")).toBe(true);
	expect(route("nn-features")).toBe(false);
	expect(route("direct")).toBe(true);
});

test("keeps gyro-stabilized video on the main thread when the active stabilizer cannot run in the Worker", () => {
	// Premium stabilizer engines (different default fusion method than the
	// Worker's injected public providers) must opt out of Worker preview;
	// otherwise Direct and Adaptive would show divergent pitches.
	expect(
		hasWorkerIncompatibleVisuals(
			[
				{
					type: "video",
					elements: [
						{
							type: "video",
							params: { "gyro.enabled": true },
						},
					],
				},
			],
			{ stabilizerSupportsWorkerPreview: () => false },
		),
	).toBe(true);
});

test("keeps gyro-stabilized video in the Worker when the public baseline stabilizer is active", () => {
	expect(
		hasWorkerIncompatibleVisuals(
			[
				{
					type: "video",
					elements: [
						{
							type: "video",
							params: {
								"gyro.enabled": true,
								"panorama.stitchMode": "direct",
							},
						},
					],
				},
			],
			{ panoramaSupportsWorkerPreview: () => true },
		),
	).toBe(false);
});
test("keeps native source textures on the host compositor and web on the Worker", () => {
	const tracks = [
		{
			type: "video",
			elements: [
				{
					type: "video",
					params: { "gyro.enabled": true, "panorama.stitchMode": "direct" },
				},
			],
		},
	];
	const incompatible = hasWorkerIncompatibleVisuals(tracks, {
		stabilizerSupportsWorkerPreview: () => true,
		panoramaSupportsWorkerPreview: () => true,
	});
	expect(incompatible).toBe(false);
	// Native source handles remain on the host GPU. Materializing every source
	// as RGBA just to enter the WASM Worker is not a realtime preview route.
	for (const decodeBackend of ["web", "native", null] as const) {
		expect(
			shouldUseWorkerPreviewForScene({
				isWorkerSurfaceSession: true,
				decodeBackend,
				hasWorkerIncompatibleVisuals: incompatible,
			}),
		).toBe(decodeBackend === "web");
	}
});

test("resolvePreviewSurfaceMode selects degraded, worker, or main-gpu consistently", () => {
	expect(
		resolvePreviewSurfaceMode({
			isDegraded: true,
			isWorkerSurfaceSession: true,
			workerSurfaceAvailable: true,
			decodeBackend: "web",
			hasWorkerIncompatibleVisuals: false,
		}),
	).toBe("degraded");
	expect(
		resolvePreviewSurfaceMode({
			isDegraded: false,
			isWorkerSurfaceSession: true,
			workerSurfaceAvailable: true,
			decodeBackend: "web",
			hasWorkerIncompatibleVisuals: false,
		}),
	).toBe("worker");
	expect(
		resolvePreviewSurfaceMode({
			isDegraded: false,
			isWorkerSurfaceSession: true,
			workerSurfaceAvailable: false,
			decodeBackend: "web",
			hasWorkerIncompatibleVisuals: false,
		}),
	).toBe("main-gpu");
	expect(
		resolvePreviewSurfaceMode({
			isDegraded: false,
			isWorkerSurfaceSession: true,
			workerSurfaceAvailable: true,
			decodeBackend: "native",
			hasWorkerIncompatibleVisuals: false,
		}),
	).toBe("main-gpu");
	expect(
		resolvePreviewSurfaceMode({
			isDegraded: false,
			isWorkerSurfaceSession: true,
			workerSurfaceAvailable: true,
			decodeBackend: "web",
			hasWorkerIncompatibleVisuals: true,
		}),
	).toBe("main-gpu");
});
