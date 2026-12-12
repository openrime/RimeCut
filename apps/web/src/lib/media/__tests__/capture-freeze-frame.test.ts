import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { captureFreezeFrame } from "../capture-freeze-frame";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import { getRendererVideoCache } from "@/services/renderer/video-cache-resolver";
import * as panorama from "@rimecut/plugin-panorama/runtime";
import type { MediaAsset } from "@/lib/media/types";
import { mt, videoElement } from "@/test-utils/factories";

const originalDocument = Object.getOwnPropertyDescriptor(
	globalThis,
	"document",
);
afterEach(() => {
	mock.restore();
	if (originalDocument)
		Object.defineProperty(globalThis, "document", originalDocument);
	else Reflect.deleteProperty(globalThis, "document");
});

function fixture(panoramic = true) {
	const source = {
		kind: "file" as const,
		file: new File(["video"], "video.mp4"),
	};
	const asset = {
		id: "video",
		name: "video.mp4",
		type: "video",
		source,
		width: 7680,
		height: 3840,
	} as MediaAsset;
	const element = videoElement({
		id: "target",
		mediaId: asset.id,
		duration: mt(10),
		trimStart: mt(2),
		params: { "panorama.pan": 37 },
	});
	const decode = spyOn(
		getRendererVideoCache(),
		"getExactFrameAt",
	).mockResolvedValue({
		kind: "video-frame",
		source: {} as VideoFrame,
		width: 7680,
		height: 3840,
		timestamp: 3,
	});
	spyOn(panorama, "resolvePanoramicMetadata").mockReturnValue(
		panoramic ? { projection: "equirectangular" } : undefined,
	);
	spyOn(injectionDispatcher, "dispatch").mockImplementation(((
		point: string,
		context: { params: Record<string, unknown> },
	) =>
		point === "render.frame" && panoramic
			? [
					{
						preTransformPasses: [
							{
								shader: "panorama-direct",
								uniforms: { pan: context.params["panorama.pan"] },
							},
						],
					},
				]
			: []) as never);
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => ({ drawImage: mock(() => {}) }),
		toBlob: (done: BlobCallback) =>
			done(new Blob(["png"], { type: "image/png" })),
	};
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => canvas },
	});
	const release = mock(() => {});
	const begin = spyOn(compositorHost, "beginExport").mockResolvedValue();
	const end = spyOn(compositorHost, "endExport").mockImplementation(() => {});
	const lease = {
		canvas: {
			width: panoramic ? 3840 : 7680,
			height: panoramic ? 2160 : 3840,
		} as OffscreenCanvas,
		release,
	};
	const render = spyOn(compositorHost, "renderExportFrame").mockResolvedValue(
		lease,
	);
	const request = {
		projectId: "freeze-test-project",
		trackId: "freeze-test-track",
		element,
		asset,
		time: mt(1),
		canvasSize: { width: 3840, height: 2160 },
	};
	return { request, decode, canvas, render, release, begin, end, lease };
}

for (const panoramic of [false, true]) {
	test(`exports one full-size ${panoramic ? "panoramic" : "ordinary"} clip frame and releases the lease`, async () => {
		const fx = fixture(panoramic);
		const width = panoramic ? 3840 : 7680;
		const height = panoramic ? 2160 : 3840;
		const blob = await captureFreezeFrame(fx.request);
		expect(blob.type).toBe("image/png");
		expect(fx.decode).toHaveBeenCalledWith(
			expect.objectContaining({
				mediaId: "video",
				time: 3,
			}),
		);
		expect(fx.begin).toHaveBeenCalledWith({ width, height });
		const [frame, textures] = fx.render.mock.calls[0];
		expect([frame.width, frame.height]).toEqual([width, height]);
		expect(frame.clear.color).toEqual([0, 0, 0, 0]);
		expect(frame.items).toHaveLength(1);
		if (panoramic)
			expect(frame.items[0]).toMatchObject({
				type: "layer",
				preTransformPasses: [
					{ shader: "panorama-direct", uniforms: { pan: 37 } },
				],
			});
		expect(textures[0]).toMatchObject({ width: 7680, height: 3840 });
		expect([fx.canvas.width, fx.canvas.height]).toEqual([width, height]);
		expect(fx.release).toHaveBeenCalledTimes(1);
		expect(fx.end).toHaveBeenCalledTimes(1);
	});
}

for (const [previewWidth, previewHeight, outputHeight] of [
	[1920, 1080, 2160],
	[1000, 500, 1920],
	[1080, 1920, 6827],
]) {
	test(`panoramic output uses width 3840 and preview ratio ${previewWidth}:${previewHeight}`, async () => {
		const fx = fixture();
		fx.request.canvasSize = { width: previewWidth, height: previewHeight };
		fx.lease.canvas.height = outputHeight;
		await captureFreezeFrame(fx.request);
		expect(fx.begin).toHaveBeenCalledWith({
			width: 3840,
			height: outputHeight,
		});
		expect(fx.render.mock.calls[0][0]).toMatchObject({
			width: 3840,
			height: outputHeight,
		});
		expect([fx.canvas.width, fx.canvas.height]).toEqual([3840, outputHeight]);
	});
}

for (const [width, height] of [
	[4096, 2160],
	[720, 1280],
]) {
	test(`ordinary video uses decoded ${width}x${height} dimensions instead of project or asset dimensions`, async () => {
		const fx = fixture(false);
		fx.request.canvasSize = { width: 1280, height: 720 };
		fx.decode.mockResolvedValue({
			kind: "video-frame",
			source: {} as VideoFrame,
			width,
			height,
			timestamp: 3,
		});
		fx.lease.canvas.width = width;
		fx.lease.canvas.height = height;
		await captureFreezeFrame(fx.request);
		expect(fx.begin).toHaveBeenCalledWith({ width, height });
		expect(fx.render.mock.calls[0][0]).toMatchObject({ width, height });
		expect([fx.canvas.width, fx.canvas.height]).toEqual([width, height]);
	});
}

for (const dual of [false, true]) {
	test(`ERP uses native ${dual ? "dual square streams" : "single ERP stream"} dimensions instead of preview size`, async () => {
		const fx = fixture();
		fx.request.element.params["panorama.mode"] = "erp";
		fx.request.canvasSize = { width: 1920, height: 1080 };
		// Deliberately differ from stored asset dimensions: decoded stream size is authoritative.
		const width = dual ? 2048 : 4096;
		fx.decode.mockResolvedValue({
			kind: "video-frame",
			source: {} as VideoFrame,
			width,
			height: 2048,
			timestamp: 3,
		});
		spyOn(getRendererVideoCache(), "hasSecondaryTrack").mockReturnValue(dual);
		fx.lease.canvas.width = 4096;
		fx.lease.canvas.height = 2048;
		await captureFreezeFrame(fx.request);
		expect(fx.begin).toHaveBeenCalledWith({ width: 4096, height: 2048 });
		expect(fx.render.mock.calls[0][0]).toMatchObject({
			width: 4096,
			height: 2048,
		});
		expect(fx.render.mock.calls[0][1][0]).toMatchObject({
			width,
			height: 2048,
		});
		expect([fx.canvas.width, fx.canvas.height]).toEqual([4096, 2048]);
	});
}

test("ERP native size follows the effective projection mode at the seek time", async () => {
	const fx = fixture();
	fx.request.element.startTime = mt(0.5);
	fx.request.element.params["panorama.mode"] = "little-planet";
	fx.request.element.movements = [
		{
			id: "erp-view",
			presetId: "view",
			label: "ERP",
			startTime: 0,
			duration: mt(1),
			curveStart: 0,
			curveEnd: 1,
			channels: {},
			params: { "panorama.mode": "erp" },
		},
	];
	fx.lease.canvas.width = 7680;
	fx.lease.canvas.height = 3840;
	await captureFreezeFrame(fx.request);
	expect(fx.render.mock.calls[0][0]).toMatchObject({
		width: 7680,
		height: 3840,
	});
});

test("does not encode an unprojected panorama if its pipeline is unavailable", async () => {
	const fx = fixture();
	spyOn(injectionDispatcher, "dispatch").mockImplementation(() => [] as never);
	await expect(captureFreezeFrame(fx.request)).rejects.toThrow("panorama");
	expect(fx.render).not.toHaveBeenCalled();
	expect(fx.end).toHaveBeenCalledTimes(1);
});

test("releases the export surface when image encoding fails", async () => {
	const fx = fixture();
	fx.canvas.toBlob = (done) => done(null);
	await expect(captureFreezeFrame(fx.request)).rejects.toThrow(
		"PNG encoding failed",
	);
	expect(fx.release).toHaveBeenCalledTimes(1);
	expect(fx.end).toHaveBeenCalledTimes(1);
});

test("rejects scaled output instead of resizing it to pretend full resolution", async () => {
	const fx = fixture();
	fx.lease.canvas.width = 640;
	await expect(captureFreezeFrame(fx.request)).rejects.toThrow("resolution");
	expect(fx.release).toHaveBeenCalledTimes(1);
	expect(fx.end).toHaveBeenCalledTimes(1);
});

test("does not end an export session owned by another caller", async () => {
	const fx = fixture();
	fx.begin.mockRejectedValue(new Error("Export ownership is already active"));
	await expect(captureFreezeFrame(fx.request)).rejects.toThrow("ownership");
	expect(fx.end).not.toHaveBeenCalled();
	expect(fx.render).not.toHaveBeenCalled();
});
