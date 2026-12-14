import { preparedSourceFrames } from "../source-frame-observation";
import { afterEach, describe, expect, test } from "bun:test";
import { spyOn } from "bun:test";
import { HostTextureRasterizer } from "../scene-rasterizer";
import * as imageLoader from "../nodes/image-node";
import { portableMediaMetadata } from "@/lib/headless/portable-media-metadata";
import { prepareWorkerSceneFrame } from "@/lib/headless/worker-frame-evaluator";
import { toPortablePreparedFrame } from "@/lib/headless/portable-frame";
import type { MediaAsset } from "@/lib/media/types";
import { TICKS_PER_SECOND, mediaTime, mediaTimeToSeconds } from "@/lib/wasm";
import type {
	LayerDescriptor,
	TextureUploadDescriptor,
} from "../compositor/types";
import type {
	PreparedSceneFrame,
	SceneFrameRequest,
} from "../scene-frame-adapter";
import {
	dispatchFramePresented,
	HostSceneResources,
	prepareHostSceneFrame,
	type PrepareHostSceneFrameOptions,
} from "../scene-frame-host";
import { TIMELINE_SOURCE_OWNER } from "@rimecut/api/plugin";
import {
	setRendererVideoCache,
	type RendererVideoFrame,
} from "../video-cache-resolver";
import { compositorHost } from "../compositor/compositor-host";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { RenderFailure } from "@rimecut/api";
import type {
	FrameReadback,
	ProgramPassSubmission,
	RenderFrameContext,
	RenderFramePresentedContext,
	RenderPrepareContext,
} from "@rimecut/api";

afterEach(() => setRendererVideoCache(null));

/**
 * Prepared ids carry the renderer surface namespace (`__scene:N:`) in front of
 * the Rust scene-frame id. The suffix must stay the Rust id so a frame keeps
 * its occurrence-scoped texture identity within one surface.
 */
function surfaceScopedId(id: string): RegExp {
	return new RegExp(`^__scene:\\d+:${id}$`);
}

const VIDEO_ASSET: MediaAsset = {
	id: "media-1",
	name: "clip",
	type: "video",
	size: 1,
	lastModified: 0,
	width: 1920,
	height: 1080,
	duration: 10,
	fps: 30,
	source: { kind: "file", file: new File([], "clip.mp4") },
	url: "blob:clip",
};

function videoRequest({
	time = 120_000,
	retime,
}: {
	time?: number;
	retime?: Record<string, unknown>;
} = {}): SceneFrameRequest {
	return {
		payload: {
			id: "scene-1",
			tracks: {
				main: {
					id: "main",
					type: "video",
					elements: [
						{
							id: "clip",
							name: "Clip",
							type: "video",
							mediaId: "media-1",
							startTime: 0,
							duration: 10 * TICKS_PER_SECOND,
							trimStart: 0,
							trimEnd: 0,
							params: {},
							...(retime ? { retime } : {}),
						},
					],
				},
				overlay: [],
				audio: [],
			},
		},
		time,
		width: 1920,
		height: 1080,
		positionScale: 1,
		background: { type: "color", color: "#000000" },
	};
}

type SampleResult = RendererVideoFrame;

type DecodeCall = {
	readonly mediaId: string;
	readonly time: number;
	readonly instanceKey?: string;
};

function installVideoCache(
	result: SampleResult | ((call: DecodeCall) => SampleResult),
): DecodeCall[] {
	const calls: DecodeCall[] = [];
	// The native renderer cache legitimately returns variants wider than the
	// web cache's declared WrappedVideoFrame; the host consumes the union.
	setRendererVideoCache({
		releaseSourceOwner: () => {},
		hasSecondaryTrack: () => false,
		getFrameAt: async (call: DecodeCall) => {
			calls.push(call);
			const sample = typeof result === "function" ? result(call) : result;
			return sample;
		},
		// Exact (cover/export) preparation requests this seam directly; the
		// fixture must answer it with the same sample as the playback path.
		getExactFrameAt: async (call: DecodeCall) => {
			calls.push(call);
			const sample = typeof result === "function" ? result(call) : result;
			return sample;
		},
	});
	return calls;
}

async function renderFrame(
	request: SceneFrameRequest,
	assets: readonly MediaAsset[],
	options: Partial<PrepareHostSceneFrameOptions> = {},
) {
	const resources = new HostSceneResources();
	try {
		return await prepareHostSceneFrame(request, assets, {
			resources,
			exact: false,
			...options,
		});
	} finally {
		resources.dispose();
	}
}

/**
 * Bun's headless `OffscreenCanvas` exposes a 2d context stub without
 * `clearRect`, so the transparent-placeholder path would throw instead of
 * materializing a placeholder source. Stand in a minimal canvas whose
 * context supports the one paint operation that path performs.
 */
function installPlaceholderCanvas(): () => void {
	const previous: typeof OffscreenCanvas | undefined =
		globalThis.OffscreenCanvas;
	class PlaceholderCanvas {
		width: number;
		height: number;
		constructor(width: number, height: number) {
			this.width = width;
			this.height = height;
		}
		getContext() {
			return { clearRect: () => undefined };
		}
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		writable: true,
		value: PlaceholderCanvas,
	});
	return () => {
		if (previous === undefined) {
			Reflect.deleteProperty(globalThis, "OffscreenCanvas");
			return;
		}
		Object.defineProperty(globalThis, "OffscreenCanvas", {
			configurable: true,
			writable: true,
			value: previous,
		});
	};
}

describe("host decoded-frame variants", () => {
	test("forwards the native texture handle instead of inventing an external source", async () => {
		installVideoCache({
			kind: "native-texture",
			textureId: "native-42",
			width: 1920,
			height: 1080,
			timestamp: 0,
		});

		const prepared = await renderFrame(videoRequest(), [VIDEO_ASSET]);

		expect(prepared.textures).toHaveLength(1);
		const texture = prepared.textures[0];
		if (!texture) throw new Error("expected one materialized texture");
		expect(texture.kind).toBe("native-texture");
		if (texture.kind !== "native-texture") return;
		expect(texture.textureId).toBe("native-42");
		expect(texture.sourceTimestampSeconds).toBe(0);
		expect("source" in texture).toBe(false);
	});

	test("waits for the first frame when the preview pipeline is still cold", async () => {
		let exactCalls = 0;
		const dispatchedRequests: unknown[] = [];
		setRendererVideoCache({
			releaseSourceOwner: () => {},
			hasSecondaryTrack: () => false,
			getFrameAt: async (request: unknown) => {
				dispatchedRequests.push(request);
				// Cold pipeline + sync miss: nothing decoded yet this frame.
				return null;
			},
			getExactFrameAt: async () => {
				exactCalls++;
				return {
					kind: "video-frame",
					source: {} as VideoFrame,
					width: 1920,
					height: 1080,
					timestamp: 0,
				};
			},
		});

		const restoreCanvas = installPlaceholderCanvas();
		try {
			const prepared = await renderFrame(videoRequest(), [VIDEO_ASSET]);
			try {
				// Skip contract: the non-exact path routes through getFrameAt
				// (never a direct exact seek); a not-ready null synthesizes a
				// transparent placeholder descriptor so the Rust descriptor list
				// stays 1:1 — no missing-texture error, no frame abort, no RAF
				// stall. Cold-entry playback renders the clip invisible for that
				// pass and retries next frame.
				expect(dispatchedRequests).toHaveLength(1);
				expect(exactCalls).toBe(0);
				expect(prepared.textures).toHaveLength(1);
				expect(prepared.textures[0]?.kind).toBe("placeholder");
			} finally {
				prepared.release();
			}
		} finally {
			restoreCanvas();
		}
	});
	test("retries one transient exact miss for an independent cover capture", async () => {
		let exactCalls = 0;
		const frame = {
			kind: "video-frame" as const,
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0,
		};
		setRendererVideoCache({
			getFrameAt: async () => null,
			releaseSourceOwner: () => {},
			hasSecondaryTrack: () => false,
			getExactFrameAt: async () => {
				exactCalls++;
				return exactCalls === 1 ? null : frame;
			},
		});
		const prepared = await renderFrame(videoRequest(), [VIDEO_ASSET], {
			exact: true,
		});
		try {
			expect(exactCalls).toBe(2);
			expect(prepared.textures[0]?.kind).toBe("video-frame");
		} finally {
			prepared.release();
		}
	});

	test("preserves the placeholder variant and its pending texture", async () => {
		const placeholder = {} as CanvasImageSource;
		installVideoCache({
			kind: "placeholder",
			source: placeholder,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});

		const prepared = await renderFrame(videoRequest(), [VIDEO_ASSET]);

		const texture = prepared.textures[0];
		if (!texture) throw new Error("expected one materialized texture");
		expect(texture.kind).toBe("placeholder");
		if (texture.kind !== "placeholder") return;
		expect(texture.source).toBe(placeholder);
	});

	test("forwards VideoFrame samples unchanged", async () => {
		const frame = {} as VideoFrame;
		installVideoCache({
			kind: "video-frame",
			source: frame,
			width: 1920,
			height: 1080,
			timestamp: 0,
		});

		const prepared = await renderFrame(videoRequest(), [VIDEO_ASSET]);

		const texture = prepared.textures[0];
		if (!texture) throw new Error("expected one materialized texture");
		expect(texture.kind).toBe("video-frame");
		if (texture.kind !== "video-frame") return;
		expect(texture.source).toBe(frame);
	});
});

describe("host sample-bound provider timing", () => {
	test("renders and exports pose from the bound clip's decoded PTS", async () => {
		const request = videoRequest({ time: 120_000, retime: { rate: 1.5 } });
		const scene = request.payload as {
			tracks: {
				main: { elements: Record<string, unknown>[] };
				overlay: unknown[];
			};
		};
		const source = scene.tracks.main.elements[0];
		scene.tracks.overlay = [
			{
				id: "other-video",
				type: "video",
				elements: [
					{
						...source,
						id: "bound",
						trimStart: 240_000,
						params: { "gyro.enabled": true },
					},
				],
			},
			{
				id: "graphics",
				type: "graphic",
				elements: ["motion-attitude", "motion-relative"].map((id) => ({
					id,
					type: "gauge",
					name: id,
					gaugeId: id,
					sourceElementId: "bound",
					mediaId: VIDEO_ASSET.id,
					startTime: 0,
					duration: 360_000,
					trimStart: 0,
					trimEnd: 0,
					params: {},
				})),
			},
		];
		const calls = installVideoCache(({ instanceKey }) => ({
			kind: "native-texture",
			textureId: instanceKey ?? "missing",
			width: 1920,
			height: 1080,
			timestamp: instanceKey?.endsWith("other-video/bound") ? 3.25 : 1.25,
		}));
		const asset: MediaAsset = { ...VIDEO_ASSET, gyro: { hasImu: true } };
		for (const exact of [false, true]) {
			const frame = await renderFrame(request, [asset], {
				exact,
				strictMotionGauges: exact,
				motionGaugePoseSampler: async (_id, _asset, _params, pts) => ({
					sourceFrame: {
						referenceToNed: [1, 0, 0, 0],
						bodyFromFrd: [1, 0, 0, 0],
					},
					orientation: [
						Math.cos(pts / 4_000_000),
						0,
						0,
						Math.sin(pts / 4_000_000),
					],
					correction: [0.8, 0.6, 0, 0],
				}),
			});
			const layers = frame.frame.items.filter(
				(item): item is LayerDescriptor => item.type === "layer",
			);
			const motions = layers.flatMap((layer) =>
				layer.motion ? [layer.motion] : [],
			);
			expect(motions).toHaveLength(2);
			expect(
				motions.some(
					(m) => Math.abs(m.orientation[3] - Math.sin(3.25 / 4)) < 0.0001,
				),
			).toBe(true);
			expect(
				motions.some(
					(m) => Math.abs(Math.abs(m.orientation[1]) - 0.6) < 0.0001,
				),
			).toBe(true);
			expect(
				frame.textures.every((texture) => texture.kind === "native-texture"),
			).toBe(true);
			expect(frame.motionGaugeStatuses).toEqual({
				"motion-attitude": { reason: null, sourceTimeUs: 3_250_000 },
				"motion-relative": { reason: null, sourceTimeUs: 3_250_000 },
			});
		}
		expect(calls).toHaveLength(4);
	});

	test("passes the decoded sample PTS to the resolver once, not the requested source time", async () => {
		const calls = installVideoCache({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.75,
		});
		const seen: Record<string, unknown>[] = [];

		await renderFrame(
			videoRequest({ time: 120_001, retime: { rate: 1.5 } }),
			[VIDEO_ASSET],
			{
				frameContributions: [
					() => ({
						preTransformPassResolver: (input: Record<string, unknown>) => {
							seen.push(input);
							return [];
						},
					}),
				],
			},
		);

		// The authored retime position (180001.5 source ticks) is fractional;
		// the frame must still be decoded exactly once for the occurrence and
		// its real PTS must drive sample-bound correction state.
		expect(calls).toHaveLength(1);
		const call = calls[0];
		if (!call) throw new Error("expected one decode call");
		expect(call.instanceKey).toBe("main/clip");
		expect(call.time).toBeCloseTo(
			mediaTimeToSeconds({ time: mediaTime({ ticks: 180_002 }) }),
			9,
		);

		expect(seen).toHaveLength(1);
		expect(seen[0]?.sourcePtsUs).toBe(750_000);
		expect(seen[0]?.localTime).toBe(Math.round(0.75 * TICKS_PER_SECOND));
		expect(seen[0]?.elementLocalTime).toBe(120_001);
	});
});

describe("host intrinsic source dimensions", () => {
	test("reports gauge and sticker bitmap sizes so Rust keeps non-square quads", async () => {
		const previousOffscreenCanvas = globalThis.OffscreenCanvas;
		const previousImage = globalThis.Image;

		class FakeOffscreenCanvas {
			width: number;
			height: number;
			constructor(width: number, height: number) {
				this.width = width;
				this.height = height;
			}
			getContext() {
				const context: Record<string, unknown> = {};
				for (const name of [
					"save",
					"restore",
					"beginPath",
					"closePath",
					"rect",
					"roundRect",
					"clip",
					"fill",
					"stroke",
					"arc",
					"fillText",
					"lineTo",
					"moveTo",
					"rotate",
					"translate",
					"clearRect",
				]) {
					context[name] = () => undefined;
				}
				return context;
			}
		}

		class FakeImage {
			naturalWidth = 300;
			naturalHeight = 100;
			onload: (() => void) | null = null;
			onerror: (() => void) | null = null;
			set src(_value: string) {
				this.onload?.();
			}
		}

		const fakeCanvas = FakeOffscreenCanvas as unknown as typeof OffscreenCanvas;
		const fakeImage = FakeImage as unknown as typeof Image;

		globalThis.OffscreenCanvas = fakeCanvas;
		globalThis.Image = fakeImage;

		try {
			const request: SceneFrameRequest = {
				payload: {
					id: "scene-1",
					tracks: {
						main: { id: "main", type: "video", elements: [] },
						overlay: [
							{
								id: "overlay",
								type: "graphic",
								elements: [
									{
										id: "sticker-1",
										name: "Sticker",
										type: "sticker",
										stickerId: "logos:host-nonsquare",
										// Authored fallback is deliberately wrong;
										// the decoded bitmap is authoritative.
										intrinsicWidth: 512,
										intrinsicHeight: 512,
										startTime: 0,
										duration: 10 * TICKS_PER_SECOND,
										trimStart: 0,
										trimEnd: 0,
										params: {},
									},
									{
										id: "gauge-1",
										name: "Grade",
										type: "gauge",
										gaugeId: "gauge-grade",
										bindings: {},
										unitSystem: "metric",
										startTime: 0,
										duration: 10 * TICKS_PER_SECOND,
										trimStart: 0,
										trimEnd: 0,
										params: {},
									},
								],
							},
						],
						audio: [],
					},
				},
				time: 0,
				width: 1920,
				height: 1080,
				positionScale: 1,
				background: { type: "color", color: "#000000" },
			};

			const prepared = await renderFrame(request, []);

			const layers = prepared.frame.items.filter(
				(item): item is LayerDescriptor => item.type === "layer",
			);
			const sticker = layers.find((layer) =>
				layer.textureId.includes("sticker-1"),
			);
			const gauge = layers.find((layer) => layer.textureId.includes("gauge-1"));
			expect(sticker).toBeDefined();
			expect(gauge).toBeDefined();

			// 300x100 contain-fit into 1920x1080 => 1920x640 (not 1080x1080).
			expect(sticker?.transform.width).toBeCloseTo(1920, 2);
			expect(sticker?.transform.height).toBeCloseTo(640, 2);
			// gauge-grade is 512x200 => 1920x750 (not 1080x1080).
			expect(gauge?.transform.width).toBeCloseTo(1920, 2);
			expect(gauge?.transform.height).toBeCloseTo(750, 2);
		} finally {
			globalThis.OffscreenCanvas = previousOffscreenCanvas;
			globalThis.Image = previousImage;
		}
	});
});

test("offline preparation never consumes a stale playback frame", async () => {
	const stale = {
		kind: "native-texture" as const,
		textureId: "held-playback",
		width: 1920,
		height: 1080,
		timestamp: 7,
	};
	const scheduled = { ...stale, textureId: "scheduled-exact", timestamp: 1 };
	setRendererVideoCache({
		releaseSourceOwner: () => {},
		hasSecondaryTrack: () => false,
		getFrameAt: async () => stale,
		getExactFrameAt: async () => scheduled,
	});
	const frame = await renderFrame(videoRequest(), [VIDEO_ASSET], {
		exact: true,
	});
	try {
		const texture = frame.textures[0];
		expect(texture?.kind).toBe("native-texture");
		if (texture?.kind !== "native-texture")
			throw new Error("expected native texture");
		expect(texture.textureId).toBe("scheduled-exact");
	} finally {
		frame.release();
	}
});

test("native image preparation preserves its path through portable transport", async () => {
	const load = spyOn(imageLoader, "loadImageSource").mockResolvedValue({
		source: {} as CanvasImageSource,
		width: 40,
		height: 20,
	});
	const request = videoRequest();
	const scene = request.payload as {
		tracks: { main: { elements: Record<string, unknown>[] } };
	};
	scene.tracks.main.elements[0].type = "image";
	const asset: MediaAsset = {
		...VIDEO_ASSET,
		type: "image",
		source: { kind: "native-path", path: "/media/photo.png" },
		url: "asset://localhost/media/photo.png",
	};
	try {
		const prepared = await renderFrame(request, [asset]);
		try {
			const portable = toPortablePreparedFrame(
				prepared.frame,
				prepared.textures,
			);
			expect(portable.textures[0]).toMatchObject({
				kind: "asset-path",
				path: "/media/photo.png",
				width: 40,
				height: 20,
			});
		} finally {
			prepared.release();
		}
	} finally {
		load.mockRestore();
	}
});

test("unavailable optional content reports a preview diagnostic without dropping supported content", async () => {
	const warn = spyOn(console, "warn").mockImplementation(() => undefined);
	const resources = new HostSceneResources();
	const request = videoRequest();
	const scene = request.payload as {
		tracks: { main: { elements: Record<string, unknown>[] } };
	};
	scene.tracks.main.elements = [
		{
			id: "missing",
			type: "missing-plugin-shape",
			startTime: 0,
			duration: 240000,
			params: {},
		},
	];
	try {
		for (let round = 0; round < 2; round++) {
			const frame = await prepareHostSceneFrame(request, [], { resources });
			expect(
				frame.diagnostics.some(
					(diagnostic) => diagnostic.code === "unsupported-element",
				),
			).toBe(true);
			frame.release();
		}
		const capabilityWarnings = warn.mock.calls.filter(([message]) =>
			String(message).includes("unsupported-element"),
		);
		expect(capabilityWarnings).toHaveLength(1);
	} finally {
		resources.dispose();
		warn.mockRestore();
	}
});

test("missing media asset materializes a placeholder and reports a diagnostic instead of throwing", async () => {
	// Builtin templates ship `asset-bg-placeholder` on the main track and
	// previews build scenes with an empty mediaAssets list (templates.tsx
	// startTextLoop). The legacy synchronous renderer drew a gray block; the
	// host materializer must not abort the whole frame for the same input.
	const request: SceneFrameRequest = {
		payload: {
			id: "scene-1",
			tracks: {
				main: {
					id: "main",
					type: "video",
					elements: [
						{
							id: "clip",
							name: "Clip",
							type: "image",
							mediaId: "asset-bg-placeholder",
							startTime: 0,
							duration: 10 * TICKS_PER_SECOND,
							trimStart: 0,
							trimEnd: 0,
							params: {},
						},
					],
					transitions: [],
				},
				overlay: [],
			},
		},
		time: 0,
		width: 4,
		height: 4,
		background: { type: "color", color: "#000000" },
	};
	const resources = new HostSceneResources();
	const restoreCanvas = installPlaceholderCanvas();
	let prepared: PreparedSceneFrame | null = null;
	try {
		prepared = await prepareHostSceneFrame(request, [], { resources });
		expect(prepared.textures.length).toBeGreaterThanOrEqual(1);
		const missing = prepared.diagnostics.filter(
			(diagnostic) => diagnostic.code === "scene.media.missing",
		);
		expect(missing.length).toBeGreaterThan(0);
		expect(missing[0]?.occurrenceId).toBeTruthy();
	} finally {
		prepared?.release();
		resources.dispose();
		restoreCanvas();
	}
});

describe("shared prepare stage", () => {
	test("required preparation failure prevents the frame from resolving render passes", async () => {
		const failure = new RenderFailure({
			code: "frame-preparation-failed",
			message: "Required GPU preparation is unavailable",
		});
		const errors = spyOn(console, "error").mockImplementation(() => {});
		let throwRequired = true;
		let resolved = 0;
		injectionDispatcher.register({
			featureId: "test-required-prepare",
			point: "render.prepareFrame",
			handle: async () => {
				if (throwRequired) throw failure;
				throw new Error("optional handler failed");
			},
		});
		installVideoCache({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});
		try {
			const prepare = () =>
				renderFrame(videoRequest(), [VIDEO_ASSET], {
					frameContributions: [
						() => {
							resolved += 1;
							return {};
						},
					],
				});
			await expect(prepare()).rejects.toBe(failure);
			expect(resolved).toBe(0);
			throwRequired = false;
			await prepare();
			expect(resolved).toBe(1);
		} finally {
			injectionDispatcher.unregisterFeature("test-required-prepare");
			errors.mockRestore();
		}
	});

	test("prepare and pass resolution share stereo A when readback draining advances the cache to B", async () => {
		const rearA: RendererVideoFrame = {
			kind: "native-texture",
			textureId: "rear-A",
			width: 1920,
			height: 1080,
			timestamp: 0.5,
			sampleIndex: 15,
		};
		const frontA: RendererVideoFrame = {
			kind: "native-texture",
			textureId: "front-A",
			width: 1920,
			height: 1080,
			timestamp: 0.5,
			sampleIndex: 15,
			pairedRear: rearA,
		};
		const frontB: RendererVideoFrame = {
			...frontA,
			textureId: "front-B",
			timestamp: 0.533333,
			sampleIndex: 16,
			pairedRear: {
				...rearA,
				textureId: "rear-B",
				timestamp: 0.533333,
				sampleIndex: 16,
			},
		};
		let current = frontA;
		const samples: unknown[] = [];
		installVideoCache(() => current);
		injectionDispatcher.register({
			featureId: "test-stereo-snapshot",
			point: "render.prepareFrame",
			handle: (ctx) => {
				samples.push(ctx.sourceFrame);
				expect(current).toBe(frontB);
			},
		});
		try {
			await renderFrame(videoRequest(), [VIDEO_ASSET], {
				exact: false,
				takeFrameReadbacks: async () => {
					current = frontB;
					return [];
				},
				frameContributions: [
					() => ({
						preTransformPassResolver: (input: {
							sourceFrame?: RendererVideoFrame | null;
						}) => {
							samples.push(input.sourceFrame);
							return [];
						},
					}),
				],
			});
			expect(samples).toEqual([frontA, frontA]);
			expect(samples.every((sample) => sample === frontA)).toBe(true);
		} finally {
			injectionDispatcher.unregisterFeature("test-stereo-snapshot");
		}
	});

	test("polls readbacks once, awaits prepare, then resolves passes", async () => {
		const events: string[] = [];
		const seen: RenderPrepareContext[] = [];
		injectionDispatcher.register({
			featureId: "test-prepare",
			point: "render.prepareFrame",
			handle: async (ctx) => {
				events.push("prepare");
				seen.push(ctx);
			},
		});
		installVideoCache({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});
		try {
			// Readbacks are surface-scoped on the wire; the host hands this
			// surface its own bytes under the id its provider declared.
			const resources = new HostSceneResources();
			const bytes = new Uint8Array([1, 2, 3]);
			const foreign = new Uint8Array([9, 9, 9]);
			try {
				await prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], {
					resources,
					exact: false,
					takeFrameReadbacks: async () => {
						events.push("readbacks");
						return [
							{ id: "controlpts", bytes: foreign, frameIndex: 9 },
							{ id: `${resources.namespace}controlpts`, bytes, frameIndex: 9 },
						];
					},
					frameContributions: [
						() => {
							events.push("frame");
							return {};
						},
					],
				});
			} finally {
				resources.dispose();
			}

			expect(events).toEqual(["readbacks", "prepare", "frame"]);
			expect(seen).toHaveLength(1);
			const ctx = seen[0];
			if (!ctx) throw new Error("prepare context missing");
			// Only this surface's bytes survive, under the declared id.
			expect(ctx.readbacks.map((readback) => readback.id)).toEqual([
				"controlpts",
			]);
			expect(ctx.readbacks[0]?.bytes).toBe(bytes);
			expect(ctx.readbacks[0]?.frameIndex).toBe(9);
			expect(ctx.instanceKey).toBe("main/clip");
			expect(ctx.sourcePtsUs).toBe(500_000);
			expect(ctx.sourceWidth).toBe(1920);
			expect(ctx.sourceHeight).toBe(1080);
			expect(ctx.elementLocalTime).toBe(120_000);
			expect(typeof ctx.frameIndex).toBe("number");
		} finally {
			injectionDispatcher.unregisterFeature("test-prepare");
		}
	});

	test("advances the host submission index for every prepared frame", async () => {
		const indices: number[] = [];
		injectionDispatcher.register({
			featureId: "test-prepare-index",
			point: "render.prepareFrame",
			handle: (ctx) => {
				indices.push(ctx.frameIndex);
			},
		});
		installVideoCache({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});
		try {
			const first = await renderFrame(videoRequest(), [VIDEO_ASSET]);
			const second = await renderFrame(videoRequest(), [VIDEO_ASSET]);
			expect(indices).toHaveLength(2);
			expect(indices[1]).toBe((indices[0] ?? 0) + 1);
			expect(first.frame.frameIndex).toBe(indices[0]);
			expect(second.frame.frameIndex).toBe(indices[1]);
		} finally {
			injectionDispatcher.unregisterFeature("test-prepare-index");
		}
	});

	test("keeps rendering when the readback seam fails", async () => {
		installVideoCache({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});
		const prepared = await renderFrame(videoRequest(), [VIDEO_ASSET], {
			takeFrameReadbacks: async () => {
				throw new Error("GPU not initialized");
			},
		});
		expect(prepared.textures.length).toBeGreaterThan(0);
	});

	test("submits this frame's exact decoded source before render passes resolve", async () => {
		const events: string[] = [];
		const resources = new HostSceneResources();
		const previousBytes = new Uint8Array([9]);
		const calls: Array<{
			submission: ProgramPassSubmission;
			textures: readonly TextureUploadDescriptor[];
		}> = [];
		const sampleSource = {} as VideoFrame;
		installVideoCache({
			kind: "video-frame",
			source: sampleSource,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});
		let prepareContext: RenderPrepareContext | undefined;
		let submitted: readonly FrameReadback[] = [];
		injectionDispatcher.register({
			featureId: "test-prepare-textures",
			point: "render.prepareFrame",
			handle: async (ctx) => {
				events.push("prepare");
				prepareContext = ctx;
				submitted =
					(await ctx.submitPreparePasses?.([
						{
							op: "readback",
							shader: "",
							readback: { id: "mesh", source: { kind: "frame-source" } },
						},
					])) ?? [];
				events.push("submitted");
			},
		});
		try {
			const frame = await (async () => {
				try {
					return await prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], {
						resources,
						exact: false,
						takeFrameReadbacks: async () => {
							events.push("readbacks");
							return [
								{
									id: `${resources.namespace}previous`,
									bytes: previousBytes,
									frameIndex: 3,
								},
							];
						},
						frameContributions: [
							() => {
								events.push("frame");
								return {};
							},
						],
						runProgramPasses: async (submission, textures = []) => {
							events.push("submit");
							calls.push({ submission, textures });
							const readback = submission.passes[0] as
								| { readback?: { id?: string } }
								| undefined;
							return [
								{
									id: readback?.readback?.id ?? "",
									bytes: new Uint8Array([1]),
									frameIndex: submission.frameIndex,
								},
							];
						},
					});
				} finally {
					resources.dispose();
				}
			})();
			const ctx = prepareContext;
			if (!ctx) throw new Error("prepare context missing");
			expect(events).toEqual([
				"readbacks",
				"prepare",
				"submit",
				"submitted",
				"frame",
			]);
			const call = calls[0];
			if (!call) throw new Error("prepare submission missing");
			expect(call.submission.frameIndex).toBe(ctx.frameIndex);
			expect(call.submission.sourceTextureId).toMatch(
				surfaceScopedId("source:main/clip:video"),
			);
			expect(call.submission.sourceWidth).toBe(1920);
			expect(call.submission.sourceHeight).toBe(1080);
			expect(call.submission.auxTextureId).toBeUndefined();
			expect(ctx.surfaceId).toBeDefined();
			expect(
				call.submission.sourceTextureId.startsWith(ctx.surfaceId ?? "?"),
			).toBe(true);
			expect(ctx.outputWidth).toBe(1920);
			expect(ctx.outputHeight).toBe(1080);
			expect(call.textures).toHaveLength(1);
			const sourceTexture = call.textures[0];
			expect(sourceTexture?.id).toBe(call.submission.sourceTextureId);
			expect(sourceTexture).toMatchObject({
				kind: "video-frame",
				width: 1920,
				height: 1080,
			});
			expect(
				sourceTexture?.kind === "video-frame"
					? sourceTexture.source
					: undefined,
			).toBe(sampleSource);
			// Carried readbacks stay previous-submission bytes under the id this
			// surface's provider declared; the prepare submission's own bytes
			// only return to the provider that asked.
			expect(ctx.readbacks.map((readback) => readback.id)).toEqual([
				"previous",
			]);
			expect(ctx.readbacks[0]?.bytes).toBe(previousBytes);
			expect(submitted.map((readback) => readback.id)).toEqual(["mesh"]);
			expect(submitted[0]?.frameIndex).toBe(ctx.frameIndex);
			expect(ctx.readbacks.some((readback) => readback.id === "mesh")).toBe(
				false,
			);
			// The render frame keeps the same surface-scoped id as the prepare
			// submission: one decode, one upload, no second occurrence entry.
			expect(
				frame.textures.find((texture) => texture.id === sourceTexture?.id),
			).toMatchObject({
				kind: "video-frame",
				width: 1920,
				height: 1080,
			});
		} finally {
			injectionDispatcher.unregisterFeature("test-prepare-textures");
		}
	});

	test("registers the provider's rear sample with the prepare submission", async () => {
		const calls: Array<{
			submission: ProgramPassSubmission;
			textures: readonly TextureUploadDescriptor[];
		}> = [];
		const rearSource = {} as CanvasImageSource;
		installVideoCache({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});
		injectionDispatcher.register({
			featureId: "test-prepare-rear",
			point: "render.prepareFrame",
			handle: async (ctx) => {
				ctx.registerPrepareTexture?.({
					id: "pano-rear:source:main/clip:video",
					frame: {
						kind: "external",
						source: rearSource,
						width: 960,
						height: 540,
						timestamp: 0.5,
					},
				});
				await ctx.submitPreparePasses?.([
					{
						op: "compute",
						shader: "capture",
						textures: [
							{ group: 2, binding: 0, texture: { kind: "frame-aux" } },
						],
					},
				]);
			},
		});
		try {
			const frame = await renderFrame(videoRequest(), [VIDEO_ASSET], {
				runProgramPasses: async (submission, textures = []) => {
					calls.push({ submission, textures });
					return [];
				},
			});
			const call = calls[0];
			if (!call) throw new Error("prepare submission missing");
			expect(call.submission.auxTextureId).toMatch(
				surfaceScopedId("pano-rear:source:main/clip:video"),
			);
			// The pass samples `frame-aux`; the host binds this frame's rear id
			// onto it so the compositor never falls back to a stale auxiliary.
			expect(call.submission.passes[0]).toMatchObject({
				auxTextureId: call.submission.auxTextureId,
			});
			expect(call.textures).toHaveLength(2);
			const source = call.textures[0];
			expect(source?.id).toMatch(surfaceScopedId("source:main/clip:video"));
			const rear = call.textures[1];
			const auxTextureId = call.submission.auxTextureId;
			if (!auxTextureId) throw new Error("prepare submission has no rear id");
			expect(rear?.id).toBe(auxTextureId);
			expect(rear).toMatchObject({
				kind: "external",
				width: 960,
				height: 540,
			});
			expect(rear?.kind === "external" ? rear.source : undefined).toBe(
				rearSource,
			);
			// The render submission keeps sampling the registered rear by id.
			expect(
				frame.textures.find((texture) => texture.id === rear?.id),
			).toMatchObject({
				kind: "external",
				width: 960,
				height: 540,
			});
		} finally {
			injectionDispatcher.unregisterFeature("test-prepare-rear");
		}
	});

	test("refuses a prepare submission that samples frame-aux without a registered rear", async () => {
		let failure: Error | undefined;
		const submissions: ProgramPassSubmission[] = [];
		installVideoCache({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});
		injectionDispatcher.register({
			featureId: "test-prepare-missing-rear",
			point: "render.prepareFrame",
			handle: async (ctx) => {
				try {
					await ctx.submitPreparePasses?.([
						{
							op: "compute",
							shader: "capture",
							textures: [
								{ group: 2, binding: 0, texture: { kind: "frame-aux" } },
							],
						},
					]);
				} catch (error) {
					failure = error instanceof Error ? error : new Error(String(error));
				}
			},
		});
		try {
			await renderFrame(videoRequest(), [VIDEO_ASSET], {
				runProgramPasses: async (submission) => {
					submissions.push(submission);
					return [];
				},
			});
			expect(failure?.message).toContain(
				"no rear texture was registered for this frame",
			);
			// Nothing was submitted: the compositor cannot silently bind a
			// stale secondary texture or its fallback.
			expect(submissions).toHaveLength(0);
		} finally {
			injectionDispatcher.unregisterFeature("test-prepare-missing-rear");
		}
	});

	test("propagates the scene output size, not the decoded source size", async () => {
		installVideoCache({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});
		let prepareContext: RenderPrepareContext | undefined;
		let renderContext: RenderFrameContext | undefined;
		injectionDispatcher.register({
			featureId: "test-output-size",
			point: "render.prepareFrame",
			handle: (ctx) => {
				prepareContext = ctx;
			},
		});
		try {
			await renderFrame(
				{ ...videoRequest(), width: 960, height: 540 },
				[VIDEO_ASSET],
				{
					frameContributions: [
						(context) => {
							renderContext = context;
							return {};
						},
					],
				},
			);
			if (!prepareContext) throw new Error("prepare context missing");
			if (!renderContext) throw new Error("render context missing");
			// The decoded sample stays the source size; output-density work
			// must be sized from the scene frame request.
			expect(prepareContext.sourceWidth).toBe(1920);
			expect(prepareContext.sourceHeight).toBe(1080);
			expect(prepareContext.outputWidth).toBe(960);
			expect(prepareContext.outputHeight).toBe(540);
			expect(renderContext.outputWidth).toBe(960);
			expect(renderContext.outputHeight).toBe(540);
		} finally {
			injectionDispatcher.unregisterFeature("test-output-size");
		}
	});

	test("dispatches presented feedback against the presented frame identity", async () => {
		const presented: RenderFramePresentedContext[] = [];
		const submissions: ProgramPassSubmission[] = [];
		const finished = Promise.withResolvers<void>();
		installVideoCache({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});
		injectionDispatcher.register({
			featureId: "test-presented",
			point: "render.framePresented",
			handle: async (ctx) => {
				presented.push(ctx);
				await ctx.submitPasses?.([{ op: "readback", shader: "" }]);
				if (presented.length === 2) finished.resolve();
			},
		});
		try {
			const frame = await renderFrame(videoRequest(), [VIDEO_ASSET], {
				runProgramPasses: async () => [],
			});
			const runner = async (submission: ProgramPassSubmission) => {
				submissions.push(submission);
				return [];
			};
			dispatchFramePresented(frame, true, runner);
			dispatchFramePresented(frame, false, runner);
			await finished.promise;
			expect(presented.map((ctx) => ctx.presented)).toEqual([true, false]);
			expect(presented[0]?.sourcePtsUs).toBe(500_000);
			expect(presented[0]?.surfaceId).toBeDefined();
			expect(submissions).toHaveLength(2);
			for (const submission of submissions) {
				expect(submission.sourceTextureId).toMatch(
					surfaceScopedId("source:main/clip:video"),
				);
				expect(submission.sourceWidth).toBe(1920);
				expect(submission.sourceHeight).toBe(1080);
				expect(submission.frameIndex).toBe(presented[0]?.frameIndex);
			}
		} finally {
			injectionDispatcher.unregisterFeature("test-presented");
		}
	});

	test("omits the prepare seam and submits nothing when no runner is supplied", async () => {
		const runnerCalls: ProgramPassSubmission[] = [];
		let prepareContext: RenderPrepareContext | undefined;
		installVideoCache({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: 1920,
			height: 1080,
			timestamp: 0.5,
		});
		injectionDispatcher.register({
			featureId: "test-prepare-direct",
			point: "render.prepareFrame",
			handle: (ctx) => {
				prepareContext = ctx;
			},
		});
		try {
			await renderFrame(videoRequest(), [VIDEO_ASSET]);
			if (!prepareContext) throw new Error("prepare context missing");
			expect(prepareContext.submitPreparePasses).toBeUndefined();
			expect(prepareContext.registerPrepareTexture).toBeUndefined();
			await renderFrame(videoRequest(), [VIDEO_ASSET], {
				runProgramPasses: async (submission) => {
					runnerCalls.push(submission);
					return [];
				},
			});
			expect(runnerCalls).toHaveLength(0);
		} finally {
			injectionDispatcher.unregisterFeature("test-prepare-direct");
		}
	});
});

/**
 * Reproduces the reported preview/cover interleaving: both surfaces prepare the
 * same occurrence, then the preview's presented feedback submits after the
 * cover's prepare. Before surface scoping both preparations wrote the shared
 * `source:<occurrence>:video` compositor entry, so the presented submission
 * declared the preview's sample size but resolved the cover's low-res upload.
 */
describe("host surface texture isolation", () => {
	test("preview and cover keep distinct source entries across interleaved prepares", async () => {
		const store = new Map<string, { width: number; height: number }>();
		const calls: Array<{
			readonly surface: string;
			readonly submission: ProgramPassSubmission;
		}> = [];
		let decoded = { width: 1920, height: 1080 };
		const decodeCalls = installVideoCache(() => ({
			kind: "video-frame",
			source: {} as VideoFrame,
			width: decoded.width,
			height: decoded.height,
			timestamp: 0.5,
		}));
		// Mirrors `submit_program_passes`: upload this submission's textures,
		// then require the entry named by `sourceTextureId` to match the
		// declared sample size. A shared name fails here exactly as it does in
		// the Rust guard.
		const runnerFor =
			(surface: string) =>
			async (
				submission: ProgramPassSubmission,
				textures: readonly TextureUploadDescriptor[] = [],
			) => {
				for (const texture of textures) {
					if (texture.kind === "lut3d") continue;
					store.set(texture.id, {
						width: texture.width,
						height: texture.height,
					});
				}
				calls.push({ surface, submission });
				const actual = store.get(submission.sourceTextureId);
				if (!actual) {
					throw new Error(
						`missing texture ${submission.sourceTextureId} (${surface})`,
					);
				}
				if (
					actual.width !== submission.sourceWidth ||
					actual.height !== submission.sourceHeight
				) {
					throw new Error(
						`prepare source '${submission.sourceTextureId}' dimensions ${actual.width}x${actual.height} differ from declared ${submission.sourceWidth}x${submission.sourceHeight} (${surface})`,
					);
				}
				const readbackId = readbackIdOf(submission);
				return readbackId
					? [
							{
								id: readbackId,
								bytes: new Uint8Array([surface === "cover" ? 2 : 1]),
								frameIndex: submission.frameIndex,
							},
						]
					: [];
			};
		// A provider pass carrying the two provider-owned identities that used
		// to be shared across surfaces: the program namespace and the flat
		// readback id.
		const probePass = () => ({
			op: "readback",
			shader: "",
			namespace: "adaptive/session",
			readback: { id: "grayTop", source: { kind: "frame-source" } },
		});
		const readbackIdOf = (submission: ProgramPassSubmission) => {
			const readback = submission.passes[0]?.readback;
			if (typeof readback !== "object" || readback === null) return undefined;
			if (!("id" in readback) || typeof readback.id !== "string")
				return undefined;
			return readback.id;
		};
		const namespaceOf = (submission: ProgramPassSubmission) => {
			const namespace = submission.passes[0]?.namespace;
			return typeof namespace === "string" ? namespace : undefined;
		};
		const preparedPts: RenderFramePresentedContext[] = [];
		const prepareViews: Array<{
			readonly readbacks: readonly FrameReadback[];
			readonly returned: readonly FrameReadback[];
		}> = [];
		const presentedReturns: Array<readonly FrameReadback[]> = [];
		const presented = Promise.withResolvers<void>();
		let guardFailure: unknown;
		injectionDispatcher.register({
			featureId: "test-surface-isolation",
			point: "render.frame",
			handle: () => ({
				preTransformPasses: [
					{
						shader: "probe",
						uniforms: {},
						namespace: "adaptive/session",
						readback: { id: "temporal", source: { kind: "frame-source" } },
					},
				],
			}),
		});
		injectionDispatcher.register({
			featureId: "test-surface-isolation",
			point: "render.prepareFrame",
			handle: async (ctx) => {
				const returned = (await ctx.submitPreparePasses?.([probePass()])) ?? [];
				prepareViews.push({ readbacks: ctx.readbacks, returned });
			},
		});
		injectionDispatcher.register({
			featureId: "test-surface-isolation",
			point: "render.framePresented",
			handle: async (ctx) => {
				preparedPts.push(ctx);
				try {
					presentedReturns.push(
						(await ctx.submitPasses?.([probePass()])) ?? [],
					);
				} catch (error) {
					// Presented dispatch is fire-and-forget; surface a guard
					// failure to the assertion instead of the console warning.
					guardFailure = error;
				}
				presented.resolve();
			},
		});
		const previewResources = new HostSceneResources();
		const coverResources = new HostSceneResources();
		let preview: PreparedSceneFrame | undefined;
		let cover: PreparedSceneFrame | undefined;
		try {
			preview = await prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], {
				resources: previewResources,
				exact: false,
				runProgramPasses: runnerFor("preview"),
				// Both surfaces have a pending readback under the same declared
				// id; only the preview's own bytes may reach its prepare stage.
				takeFrameReadbacks: async () => [
					{
						id: `${coverResources.namespace}grayTop`,
						bytes: new Uint8Array([2]),
						frameIndex: 1,
					},
					{
						id: `${previewResources.namespace}grayTop`,
						bytes: new Uint8Array([1]),
						frameIndex: 1,
					},
				],
			});
			// The cover captures a low-resolution sample of the same occurrence
			// while the preview is live; this is the upload that used to replace
			// the preview's 1920x1080 entry.
			decoded = { width: 640, height: 360 };
			cover = await prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], {
				resources: coverResources,
				exact: true,
				runProgramPasses: runnerFor("cover"),
			});
			// Presented feedback lands after the cover's prepare, with no
			// intervening preview render: the worst-case interleaving.
			if (!preview) throw new Error("preview preparation missing");
			dispatchFramePresented(preview, true, runnerFor("preview-presented"));
			await presented.promise;

			const previewSubmit = calls.find(
				(call) => call.surface === "preview",
			)?.submission;
			const coverSubmit = calls.find(
				(call) => call.surface === "cover",
			)?.submission;
			const presentedSubmit = calls.find(
				(call) => call.surface === "preview-presented",
			)?.submission;
			if (!previewSubmit || !coverSubmit || !presentedSubmit) {
				throw new Error("surface submissions missing");
			}
			// Same semantic occurrence on both surfaces...
			expect(previewSubmit.instanceKey).toBe(coverSubmit.instanceKey);
			// ...but each surface decodes from its OWN session: the preview reads
			// the timeline-owned session, the exact cover a surface-scoped one, so
			// the cover's seek at another tick cannot republish the mutable native
			// texture an already-prepared preview references.
			expect(decodeCalls.map((call) => call.instanceKey)).toEqual([
				"main/clip",
				`${coverResources.namespace}|main/clip`,
			]);
			// ...but the compositor entry is surface-scoped, so each keeps its
			// own decoded sample and the guard sees the declared geometry.
			expect(previewSubmit.sourceTextureId).not.toBe(
				coverSubmit.sourceTextureId,
			);
			expect(store.get(previewSubmit.sourceTextureId)).toEqual({
				width: 1920,
				height: 1080,
			});
			expect(store.get(coverSubmit.sourceTextureId)).toEqual({
				width: 640,
				height: 360,
			});
			// Presented feedback resolves the preview's sample, not the cover's.
			expect(presentedSubmit.sourceTextureId).toBe(
				previewSubmit.sourceTextureId,
			);
			expect(presentedSubmit.sourceWidth).toBe(1920);
			expect(presentedSubmit.sourceHeight).toBe(1080);
			// The Rust dimension guard saw the preview's own sample.
			expect(guardFailure).toBeUndefined();
			expect(preparedPts[0]?.surfaceId).toBeDefined();
			expect(preparedPts[0]?.surfaceId).not.toBe(coverResources.namespace);
			expect(coverResources.namespace).not.toBe(previewResources.namespace);
			// Provider-owned pass identity is per surface: the same declared
			// namespace/readback id becomes distinct on the wire, so the two
			// surfaces never write into one program resource set.
			expect(namespaceOf(previewSubmit)).toBe(
				`${previewResources.namespace}adaptive/session`,
			);
			expect(namespaceOf(coverSubmit)).toBe(
				`${coverResources.namespace}adaptive/session`,
			);
			expect(namespaceOf(previewSubmit)).not.toBe(namespaceOf(coverSubmit));
			expect(readbackIdOf(previewSubmit)).toBe(
				`${previewResources.namespace}grayTop`,
			);
			expect(readbackIdOf(coverSubmit)).toBe(
				`${coverResources.namespace}grayTop`,
			);
			// Providers see their own ids back, not the surface suffix.
			expect(prepareViews).toHaveLength(2);
			expect(prepareViews[0]?.returned.map((r) => r.id)).toEqual(["grayTop"]);
			expect(prepareViews[1]?.returned.map((r) => r.id)).toEqual(["grayTop"]);
			// A drain carries both surfaces; each prepare stage receives only its
			// own bytes, so a capture surface draining first cannot steal the
			// preview's feedback (and the preview cannot steal the cover's).
			expect(prepareViews[0]?.readbacks.map((r) => r.id)).toEqual(["grayTop"]);
			expect(prepareViews[0]?.readbacks[0]?.bytes[0]).toBe(1);
			expect(prepareViews[1]?.readbacks.map((r) => r.id)).toEqual(["grayTop"]);
			expect(prepareViews[1]?.readbacks[0]?.bytes[0]).toBe(2);
			// Presented feedback restores the declared id the same way.
			expect(readbackIdOf(presentedSubmit)).toBe(
				`${previewResources.namespace}grayTop`,
			);
			expect(presentedReturns[0]?.map((r) => r.id)).toEqual(["grayTop"]);
			// The render frame carries the same per-surface identity, so the
			// frame submission cannot reuse the cover's program resources.
			const layerPass = preview.frame.items
				.flatMap((item) => (item.type === "layer" ? [item] : []))
				.flatMap((layer) => layer.preTransformPasses ?? [])[0];
			expect(layerPass?.namespace).toBe(
				`${previewResources.namespace}adaptive/session`,
			);
			expect(layerPass?.readback?.id).toBe(
				`${previewResources.namespace}temporal`,
			);
		} finally {
			injectionDispatcher.unregisterFeature("test-surface-isolation");
			preview?.release();
			cover?.release();
			previewResources.dispose();
			coverResources.dispose();
		}
	});
});

test("disposing a surface releases only its scoped provider resources", async () => {
	const releases: Array<{ scope: string; namespace: string }> = [];
	const release = spyOn(
		compositorHost,
		"releaseSurfaceProgramResources",
	).mockImplementation(async (scope: string, namespace: string) => {
		releases.push({ scope, namespace });
	});
	injectionDispatcher.register({
		featureId: "test-surface-release",
		point: "render.frame",
		handle: () => ({
			preTransformPasses: [
				{ shader: "probe", uniforms: {}, namespace: "adaptive/session" },
			],
		}),
	});
	installVideoCache({
		kind: "video-frame",
		source: {} as VideoFrame,
		width: 1920,
		height: 1080,
		timestamp: 0.5,
	});
	const resources = new HostSceneResources();
	let prepared: PreparedSceneFrame | undefined;
	try {
		prepared = await prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], {
			resources,
			exact: false,
		});
		prepared.release();
		resources.dispose();
		// Provider teardown is enqueued so it settles before the GPU namespaces
		// die; the surface's own resource release runs once it drains.
		await resources.whenDisposed();
		// The disposed surface frees exactly its own namespace copy; sibling
		// surfaces (and the shared frame cache) are untouched.
		expect(releases).toEqual([
			{ scope: resources.namespace, namespace: "adaptive/session" },
		]);
	} finally {
		release.mockRestore();
		injectionDispatcher.unregisterFeature("test-surface-release");
		prepared?.release();
		resources.dispose();
		await resources.whenDisposed();
	}
});

test("threads one decoder owner tuple through the front sample and provider requests", async () => {
	const decodeCalls = installVideoCache(() => ({
		kind: "video-frame",
		source: {} as VideoFrame,
		width: 1920,
		height: 1080,
		timestamp: 0.5,
	}));
	const prepareKeys: Array<{
		readonly surfaceId?: string;
		readonly instanceKey: string;
		readonly sourceInstanceKey: string;
	}> = [];
	const resolverInputs: Array<Record<string, unknown>> = [];
	injectionDispatcher.register({
		featureId: "test-owner-tuple",
		point: "render.prepareFrame",
		handle: async (ctx) => {
			prepareKeys.push({
				surfaceId: ctx.surfaceId,
				instanceKey: ctx.instanceKey,
				sourceInstanceKey: ctx.sourceInstanceKey,
			});
		},
	});
	injectionDispatcher.register({
		featureId: "test-owner-tuple",
		point: "render.frame",
		handle: (ctx) => ({
			preTransformPassResolver: (input: Record<string, unknown>) => {
				resolverInputs.push({
					...input,
					surfaceId: ctx.surfaceId,
					contextSourceInstanceKey: ctx.sourceInstanceKey,
				});
				return [];
			},
		}),
	});
	const previewResources = new HostSceneResources();
	const coverResources = new HostSceneResources();
	let preview: PreparedSceneFrame | undefined;
	let cover: PreparedSceneFrame | undefined;
	try {
		preview = await prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], {
			resources: previewResources,
			exact: false,
		});
		await prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], {
			resources: coverResources,
			exact: true,
		});
		// The live preview reads the timeline-owned session, which is the one
		// prewarm warms and the playback clock addresses; the exact cover owns a
		// surface-scoped session so its seek cannot republish the preview's
		// native texture.
		const previewKey = "main/clip";
		const coverKey = `${coverResources.namespace}|main/clip`;
		expect(decodeCalls.map((call) => call.instanceKey)).toEqual([
			previewKey,
			coverKey,
		]);
		expect(prepareKeys).toEqual([
			{
				surfaceId: previewResources.namespace,
				instanceKey: previewKey,
				sourceInstanceKey: previewKey,
			},
			{
				surfaceId: coverResources.namespace,
				instanceKey: previewKey,
				sourceInstanceKey: coverKey,
			},
		]);
		// One owner tuple for every sample of a frame: providers resolving the
		// rear lens from the resolver or from the prepare context receive the
		// same key the host used for the front sample.
		expect(
			resolverInputs.map((input) => ({
				instanceKey: input.instanceKey,
				sourceInstanceKey: input.sourceInstanceKey,
				contextSourceInstanceKey: input.contextSourceInstanceKey,
			})),
		).toEqual([
			{
				instanceKey: previewKey,
				sourceInstanceKey: previewKey,
				contextSourceInstanceKey: previewKey,
			},
			{
				instanceKey: previewKey,
				sourceInstanceKey: coverKey,
				contextSourceInstanceKey: coverKey,
			},
		]);
	} finally {
		injectionDispatcher.unregisterFeature("test-owner-tuple");
		preview?.release();
		cover?.release();
		previewResources.dispose();
		coverResources.dispose();
		await previewResources.whenDisposed();
		await coverResources.whenDisposed();
	}
});

test("surface disposal drains provider state before releasing its GPU namespaces", async () => {
	const events: string[] = [];
	injectionDispatcher.register({
		featureId: "test-surface-dispose",
		point: "render.surfaceDispose",
		handle: async (ctx) => {
			events.push(`provider:${ctx.surfaceId}`);
			// A failing finalize must not skip the host's cleanup.
			throw new Error("finalize failed");
		},
	});
	const release = spyOn(
		compositorHost,
		"releaseIndependentNamespace",
	).mockImplementation((namespace: string) => {
		events.push(`gpu:${namespace}`);
	});
	// The surface's own decoder sessions (exact captures own surface-scoped
	// ones) must be released with it; the timeline's sessions must not.
	const releasedOwners: string[] = [];
	setRendererVideoCache({
		getFrameAt: async () => null,
		getExactFrameAt: async () => null,
		hasSecondaryTrack: () => false,
		releaseSourceOwner: (owner: string) => {
			releasedOwners.push(owner);
		},
	});
	const resources = new HostSceneResources();
	const timelineResources = new HostSceneResources({
		sourceOwner: TIMELINE_SOURCE_OWNER,
	});
	try {
		resources.trackProgramNamespace("adaptive/");
		resources.dispose();
		timelineResources.dispose();
		await Promise.all([
			resources.whenDisposed(),
			timelineResources.whenDisposed(),
		]);
		expect(events[0]).toBe(`provider:${resources.namespace}`);
		expect(events).toContain(`gpu:${resources.namespace}`);
		expect(releasedOwners).toEqual([resources.namespace]);
		// No prepare may start from a disposed surface.
		await expect(
			prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], { resources }),
		).rejects.toThrow("Scene resources have been disposed");
		// Disposal is idempotent: a second call neither re-dispatches nor
		// releases twice.
		resources.dispose();
		await resources.whenDisposed();
		expect(
			events.filter((event) => event === `provider:${resources.namespace}`),
		).toHaveLength(1);
	} finally {
		release.mockRestore();
		injectionDispatcher.unregisterFeature("test-surface-dispose");
		timelineResources.dispose();
		await timelineResources.whenDisposed();
	}
});

describe("scene media coordinate convention", () => {
	for (const rotation of [90, 270]) {
		test(`Web display and native coded metadata produce the same ${rotation}° scene`, async () => {
			installVideoCache({
				kind: "native-texture",
				textureId: "orientation-test",
				width: 1920,
				height: 1080,
				timestamp: 0,
			});
			const native: MediaAsset = {
				...VIDEO_ASSET,
				rotation,
				dimensionSpace: "coded",
			};
			// This is also the metadata produced by Web probing a native-path
			// source in Tauri: source identity cannot determine dimension space.
			const web: MediaAsset = {
				...VIDEO_ASSET,
				source: { kind: "native-path", path: "clip.mp4" },
				width: 1080,
				height: 1920,
				rotation,
			};
			const before = structuredClone({ width: web.width, height: web.height });
			const nativeFrame = await renderFrame(videoRequest(), [native]);
			const webFrame = await renderFrame(videoRequest(), [web]);
			try {
				const nativeLayer = nativeFrame.frame.items[0];
				const webLayer = webFrame.frame.items[0];
				if (nativeLayer?.type !== "layer" || webLayer?.type !== "layer")
					throw new Error("expected video layers");
				expect(webLayer.transform).toEqual(nativeLayer.transform);
				const workerResources = new HostSceneResources();
				const rasterizer = new HostTextureRasterizer();
				try {
					const workerFrame = await prepareWorkerSceneFrame(
						videoRequest(),
						[
							{
								...native,
								dimensionSpace: undefined,
								...JSON.parse(JSON.stringify(portableMediaMetadata(native))),
							},
						],
						{
							resources: workerResources,
							rasterizer,
							projectId: "test",
							exact: false,
						},
					);
					try {
						const workerLayer = workerFrame.frame.items[0];
						if (workerLayer?.type !== "layer")
							throw new Error("expected worker video layer");
						expect(workerLayer.transform).toEqual(webLayer.transform);
					} finally {
						workerFrame.release();
					}
				} finally {
					workerResources.dispose();
					rasterizer.free();
				}

				expect({ width: web.width, height: web.height }).toEqual(before);
			} finally {
				webFrame.release();
				nativeFrame.release();
			}
		});
	}
});

test("preview attachment and exact submitted frame identity reach observations and providers", async () => {
	installVideoCache({
		kind: "video-frame",
		source: {} as VideoFrame,
		width: 1920,
		height: 1080,
		timestamp: 0.5,
	});
	const resources = new HostSceneResources();
	resources.previewSessionId = "preview-attachment-a";
	let prepare: RenderPrepareContext | undefined;
	let render: RenderFrameContext | undefined;
	injectionDispatcher.register({
		featureId: "test-preview-identity",
		point: "render.prepareFrame",
		handle: (ctx) => {
			prepare = ctx;
		},
	});
	try {
		const first = await prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], {
			resources,
			exact: false,
			frameContributions: [
				(context) => {
					render = context;
					return {};
				},
			],
		});
		const observation = preparedSourceFrames(first)[0];
		expect(observation).toMatchObject({
			previewSessionId: "preview-attachment-a",
			surfaceId: resources.namespace,
			frameIndex: prepare?.frameIndex,
			instanceKey: prepare?.instanceKey,
			sourcePtsUs: prepare?.sourcePtsUs,
		});
		expect(render?.previewSessionId).toBe("preview-attachment-a");
		expect(prepare?.previewSessionId).toBe("preview-attachment-a");
		resources.previewSessionId = "preview-attachment-b";
		const second = await prepareHostSceneFrame(videoRequest(), [VIDEO_ASSET], {
			resources,
			exact: false,
		});
		expect(preparedSourceFrames(second)[0]?.previewSessionId).toBe(
			"preview-attachment-b",
		);
		expect(preparedSourceFrames(first)[0]?.previewSessionId).toBe(
			"preview-attachment-a",
		);
		first.release();
		second.release();
	} finally {
		injectionDispatcher.unregisterFeature("test-preview-identity");
		resources.dispose();
	}
});
