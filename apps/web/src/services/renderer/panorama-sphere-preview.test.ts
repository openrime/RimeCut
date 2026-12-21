import { expect, spyOn, test } from "bun:test";
import {
	PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
	PANORAMA_SPHERE_SOURCE_PREFIX,
} from "@rimecut/panorama-contract";
import type { MediaAsset } from "@/lib/media/types";
import type { VideoElement, VideoTrack } from "@/lib/timeline";
import { mediaTimeFromSeconds } from "@/lib/wasm";
import { buildScene } from "./scene-builder";
import { HostSceneResources, prepareHostSceneFrame } from "./scene-frame-host";
import {
	buildPanoramaSphereFrame,
	getPanoramaSphereSize,
	readPreparedPanoramaSphere,
} from "./panorama-sphere-frame";
import {
	PanoramaSphereCapture,
	PanoramaSpherePreview,
} from "./panorama-sphere-preview";
import type { FrameDescriptor, LayerDescriptor } from "./compositor/types";
import { compositorHost } from "./compositor/compositor-host";
import { getRendererVideoCache } from "./video-cache-resolver";

function fixture() {
	const element: VideoElement = {
		type: "video",
		id: "sphere-clip",
		name: "Pano",
		mediaId: "sphere-media",
		startTime: mediaTimeFromSeconds({ seconds: 5 }),
		duration: mediaTimeFromSeconds({ seconds: 10 }),
		trimStart: mediaTimeFromSeconds({ seconds: 3 }),
		trimEnd: mediaTimeFromSeconds({ seconds: 1 }),
		retime: { rate: 2 },
		params: {
			"panorama.mode": "erp",
			"panorama.stitchMode": "nn-features",
			"panorama.pan": 33,
			"panorama.tilt": 17,
			"panorama.roll": 9,
			"panorama.fov": 89,
			"panorama.distortion": 0.4,
		},
	};
	const track: VideoTrack = {
		id: "main",
		name: "Main",
		type: "video",
		muted: false,
		hidden: false,
		elements: [element],
	};
	const mediaAsset: MediaAsset = {
		id: "sphere-media",
		name: "pano.mp4",
		type: "video",
		size: 0,
		lastModified: 0,
		source: { kind: "file", file: new File([], "pano.mp4") },
		panoramic: { projection: "equirectangular", needsStitching: false },
		rotation: 90,
	};
	const target = {
		trackId: track.id,
		elementId: element.id,
		mediaId: mediaAsset.id,
		namespace: "sphere-inspector:1:",
	};
	return { element, track, mediaAsset, target };
}

function sourceLayer(): LayerDescriptor {
	return {
		type: "layer",
		textureId: "front",
		transform: {
			centerX: 1024,
			centerY: 512,
			width: 2048,
			height: 1024,
			rotationDegrees: 0,
			flipX: false,
			flipY: false,
		},
		opacity: 1,
		blendMode: "normal",
		effectPassGroups: [],
		masks: [],
		sourceFrame: {
			elementId: "sphere-clip",
			sourcePtsUs: 4_960_000,
			elementLocalTime: 120_000,
		},
		preTransformPasses: [{ shader: "panorama-direct", uniforms: {} }],
	};
}

test("ERP output enables full sphere coverage and keeps output footprint parameters", () => {
	const fx = fixture();
	const { frame, fov } = buildPanoramaSphereFrame({
		source: sourceLayer(),
		element: fx.element,
		mediaAsset: fx.mediaAsset,
		localTime: 120_000,
		aspect: 16 / 9,
		width: 480,
		height: 320,
		time: 6,
		sourceKey: "front@4960000",
	});
	const layer = frame.items[0];
	if (layer.type !== "layer") throw new Error("layer required");
	expect(layer.globe).toMatchObject({
		fov: 360,
		distortion: 0.4,
		aspect: 16 / 9,
		inspector: {
			distance: 3,
			verticalFov: 45,
			width: 480,
			height: 320,
			fullCoverage: true,
		},
	});
	expect(fov).toBe(360);
	expect(
		getPanoramaSphereSize({ clientWidth: 800, clientHeight: 400 }, 2),
	).toEqual({ width: 192, height: 96 });
	expect(
		getPanoramaSphereSize({ clientWidth: 160, clientHeight: 160 }, 2),
	).toEqual({ width: 192, height: 192 });
	expect(
		getPanoramaSphereSize({ clientWidth: 160, clientHeight: 160 }, 1),
	).toEqual({ width: 160, height: 160 });
});

test("the sphere faces the current camera and reports the same lens as its footprint", () => {
	const { element, mediaAsset } = fixture();
	element.params = { ...element.params, "panorama.mode": "little-planet" };
	const build = (pan: number, tilt = 0) =>
		buildPanoramaSphereFrame({
			source: sourceLayer(),
			element,
			mediaAsset,
			localTime: 120_000,
			aspect: 9 / 16,
			width: 128,
			height: 128,
			time: 6,
			sourceKey: "front@4960000",
			previewOverride: { pan, tilt, roll: 0, fov: 110, distortion: 0.5 },
		});
	const { frame, fov } = build(180);
	const layer = frame.items[0];
	if (layer.type !== "layer" || !layer.globe)
		throw new Error("sphere layer required");
	expect(fov).toBe(110);
	expect(layer.globe).toMatchObject({
		fov,
		distortion: 0.5,
		aspect: 9 / 16,
		inspector: { fullCoverage: false },
	});
	expect(Math.abs(layer.globe.observerQuaternion[2])).toBeCloseTo(1);
	const front = build(0).frame.items[0];
	expect(
		front.type === "layer" && front.globe?.observerQuaternion[0],
	).toBeCloseTo(1);
	const beforePole = build(0, 89).frame.items[0];
	const afterPole = build(0, 91).frame.items[0];
	if (
		beforePole.type !== "layer" ||
		!beforePole.globe ||
		afterPole.type !== "layer" ||
		!afterPole.globe
	)
		throw new Error("sphere layers required");
	const next = afterPole.globe.observerQuaternion;
	const dot = beforePole.globe.observerQuaternion.reduce(
		(sum, value, index) => sum + value * next[index],
		0,
	);
	expect(Math.abs(dot)).toBeGreaterThan(0.999);
});

test("the inspector consumes only one timeline sample and does not upload it again", async () => {
	const { element, track, mediaAsset, target } = fixture();
	const sample = spyOn(getRendererVideoCache(), "getFrameAt").mockResolvedValue(
		{
			kind: "native-texture",
			textureId: "decoded-front",
			width: 640,
			height: 320,
			timestamp: 4.96,
		},
	);
	const resources = new HostSceneResources();
	const render = spyOn(
		compositorHost,
		"renderIndependentBitmap",
	).mockResolvedValue(null);
	const capture = new PanoramaSphereCapture();
	try {
		const { params } = buildScene({
			canvasSize: { width: 1920, height: 1080 },
			tracks: { main: track, overlay: [], audio: [] },
			mediaAssets: [mediaAsset],
			duration: element.startTime + element.duration,
			background: { type: "color", color: "transparent" },
			isPreview: true,
		});
		const prepare = (active: boolean) =>
			prepareHostSceneFrame(
				{
					payload: params.scenePayload,
					width: 1920,
					height: 1080,
					time: mediaTimeFromSeconds({ seconds: 6 }),
					background: params.background,
				},
				[mediaAsset],
				{
					resources,
					panoramaSphere: active ? target : undefined,
					frameContributions: [
						(ctx) => ({
							preTransformPasses: [
								{
									shader: "test-direct",
									uniforms: {},
									packedParams: [3],
									captureOnly: true,
									captureId: PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
								},
								{ shader: "test-direct", uniforms: {}, packedParams: [1] },
								...(ctx.panoramaSphereRequested
									? [
											{
												shader: "test-direct",
												uniforms: {},
												packedParams: [2],
												captureOnly: true,
												captureId: `${PANORAMA_SPHERE_SOURCE_PREFIX}4970000`,
											},
										]
									: []),
							],
						}),
					],
				},
			);
		const hidden = await prepare(false);
		expect(hidden.panoramaSphere).toBeUndefined();
		expect(hidden.frame.items[0]).toMatchObject({
			preTransformPasses: [{ packedParams: [1] }],
		});
		expect(sample).toHaveBeenCalledTimes(1);
		hidden.release();
		const shown = await prepare(true);
		try {
			expect(sample).toHaveBeenCalledTimes(2);
			expect(sample).toHaveBeenLastCalledWith({
				mediaId: mediaAsset.id,
				source: mediaAsset.source,
				time: 5,
				instanceKey: expect.stringContaining(`${track.id}/${element.id}`),
				analysisLuma: false,
			});
			expect(shown.frame.items[0]).toMatchObject({
				preTransformPasses: [{ packedParams: [1] }],
			});
			const source = shown.panoramaSphere;
			if (!source) throw new Error("The presented clip must supply its source");
			expect(source.localTime).toBe(120_000);
			expect(source.sourceKey).toContain("4960000");
			expect(source.sourceKey).toContain("4970000");
			const request = {
				...target,
				width: 480,
				height: 320,
			};
			await capture.draw(compositorHost, request, source);
			await capture.draw(compositorHost, request, {
				...source,
				previewOverride: { pan: 20 },
			});
			expect(sample).toHaveBeenCalledTimes(2);
			expect(render).toHaveBeenCalledTimes(2);
			expect(render.mock.calls.map((call) => call[1])).toEqual([[], []]);
			expect(render.mock.calls[0][0].items[0]).toMatchObject({
				globe: {
					source: {
						textureId: source.source.textureId,
						transform: { width: 384, height: 192 },
						preTransformPasses: [{ packedParams: [2] }],
					},
				},
			});
		} finally {
			shown.release();
		}
	} finally {
		await capture.release();
		resources.dispose();
		render.mockRestore();
		sample.mockRestore();
	}
});

test("scope tap is reused only when it belongs to the selected neutral projection", () => {
	const { element, mediaAsset, target } = fixture();
	const capture = (includeAnotherClip: boolean) => {
		const source = sourceLayer();
		const pass = { shader: "test-direct", uniforms: {}, packedParams: [2] };
		const scope = {
			...pass,
			captureId: PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
			captureOnly: true,
		};
		source.preTransformPasses = [
			scope,
			{ ...pass, captureId: PANORAMA_SPHERE_SOURCE_PREFIX, captureOnly: true },
		];
		const other = {
			...sourceLayer(),
			textureId: "other",
			preTransformPasses: [scope],
		};
		const frame: FrameDescriptor = {
			width: 1920,
			height: 1080,
			time: 0,
			clear: { color: [0, 0, 0, 0] },
			items: includeAnotherClip ? [source, other] : [source],
		};
		return readPreparedPanoramaSphere({
			frame,
			textureId: source.textureId,
			element,
			asset: mediaAsset,
			localTime: 120_000,
			sourcePtsUs: 4_960_000,
			namespace: target.namespace,
		});
	};
	expect(capture(false)?.sourceTap).toBe(
		PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
	);
	expect(capture(true)?.sourceTap).toBeUndefined();
});

test("the preview copies a matching ERP into the private tap only when the source changes", async () => {
	const { element, mediaAsset, target } = fixture();
	const prepare = (sourcePtsUs: number) => {
		const layer = sourceLayer();
		const pass = { shader: "test-direct", uniforms: {} };
		layer.preTransformPasses = [
			{ ...pass, captureOnly: false },
			{ ...pass, captureId: PANORAMA_SPHERE_SOURCE_PREFIX, captureOnly: true },
		];
		const frame: FrameDescriptor = {
			width: 2048,
			height: 1024,
			time: 0,
			clear: { color: [0, 0, 0, 0] },
			items: [layer],
		};
		const source = readPreparedPanoramaSphere({
			frame,
			textureId: layer.textureId,
			element,
			asset: mediaAsset,
			localTime: 0,
			sourcePtsUs,
			namespace: target.namespace,
		});
		return { layer, source };
	};
	const capture = new PanoramaSphereCapture();
	const render = spyOn(
		compositorHost,
		"renderIndependentBitmap",
	).mockResolvedValue(null);
	try {
		const first = prepare(100_000);
		expect(first.layer.preTransformPasses?.[0].captureId).toBe("erp");
		await capture.draw(
			compositorHost,
			{
				...target,
				width: 480,
				height: 320,
			},
			first.source,
		);
		const repeated = prepare(100_000);
		capture.reusePreparedSourceTap(compositorHost, repeated.source);
		expect(repeated.layer.preTransformPasses?.[0].captureId).toBeUndefined();
		expect(repeated.source?.sourceTap).toBe(first.source?.sourceTap);
		const next = prepare(200_000);
		capture.reusePreparedSourceTap(compositorHost, next.source);
		expect(next.layer.preTransformPasses?.[0].captureId).toBe("erp");
	} finally {
		await capture.release();
		render.mockRestore();
	}
});

test("only visible capture demand spends the playback budget and interaction can refresh it", () => {
	const preview = new PanoramaSpherePreview();
	const { target } = fixture();
	let visible = true;
	let released = 0;
	const unregister = preview.register(
		target,
		() => (visible ? { width: 192, height: 192 } : null),
		() => {},
	);

	expect(preview.takeRequest(true, 0)).not.toBeNull();
	expect(preview.takeRequest(true, 33)).toBeNull();
	expect(preview.takeRequest(true, 67)).not.toBeNull();
	expect(preview.getRequest()).not.toBeNull();
	expect(preview.takeRequest(true, 68)).toBeNull();
	preview.requestRefresh();
	expect(preview.takeRequest(true, 68)).not.toBeNull();
	expect(preview.takeRequest(false, 69)).not.toBeNull();

	preview.bindOwner({}, () => {
		released++;
	});
	visible = false;
	expect(preview.takeRequest(true, 70)).toBeNull();
	expect(released).toBe(1);
	visible = true;
	expect(preview.takeRequest(true, 71)).not.toBeNull();
	unregister();
	expect(preview.takeRequest(false, 72)).toBeNull();
});

test("closing or seeking releases the owner and prevents a late bitmap from reaching a reopened inspector", () => {
	const preview = new PanoramaSpherePreview();
	const { target } = fixture();
	const view = {
		width: 480,
		height: 320,
	};
	let draws = 0;
	let closes = 0;
	let releases = 0;
	let shownFov: number | undefined;
	expect(preview.getRequest()).toBeNull();
	const cleanup = preview.register(
		target,
		() => view,
		(result) => {
			draws++;
			shownFov = result?.fov;
		},
	);
	const beforeSeek = preview.getRequest();
	if (!beforeSeek) throw new Error("The open inspector must request a frame");
	preview.bindOwner({}, () => {
		releases++;
	});
	preview.reset();
	const afterSeek = preview.getRequest();
	if (!afterSeek) throw new Error("The inspector must resume after seek");
	expect(afterSeek.namespace).not.toBe(beforeSeek.namespace);
	const bitmap = {
		width: 480,
		height: 320,
		close: () => {
			closes++;
		},
	};
	const result = { bitmap, fov: 143 };
	preview.present(beforeSeek, result);
	expect(draws).toBe(0);
	preview.present(afterSeek, result);
	cleanup();
	preview.present(afterSeek, result);
	expect(draws).toBe(1);
	expect(shownFov).toBe(143);
	expect(closes).toBe(3);
	expect(releases).toBe(1);
	expect(preview.getRequest()).toBeNull();
});
