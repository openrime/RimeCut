import { afterEach, expect, test } from "bun:test";
import type {
	ProjectDocument,
	SessionRenderRequest,
} from "@rimecut/api/headless";
import type { MediaAsset } from "@/lib/media/types";
import type { TextElement } from "@/lib/timeline/types";
import { masksRegistry } from "@/lib/masks";
import {
	initializeWorkerRenderRegistries,
	type WorkerPreviewElementPatch,
} from "./worker-frame-evaluator";
import { evaluateTestWorkerFrame as evaluateWorkerFrame } from "@/test-utils/scene-frame";
import {
	effect,
	mt,
	sceneWithTracks,
	textElement,
	textTrack,
	videoElement,
} from "@/test-utils/factories";
import { loadImageSource } from "@/services/renderer/nodes/image-node";
import { storageService } from "@/services/storage/service";
import { coreWasmBindings } from "@/services/renderer/compositor/wasm-compositor";
import { setRendererVideoCache } from "@/services/renderer/video-cache-resolver";

afterEach(() => setRendererVideoCache(null));

initializeWorkerRenderRegistries();
test("worker registries include all default masks used by frame evaluation", () => {
	// Worker rendering must accept every mask offered by the editor palette,
	// including an unfinished freeform path, without an "Unknown mask" error.
	initializeWorkerRenderRegistries();
	for (const type of [
		"split",
		"cinematic-bars",
		"rectangle",
		"ellipse",
		"heart",
		"diamond",
		"star",
		"text",
		"freeform",
	] as const) {
		expect(masksRegistry.has(type), `mask ${type} registered`).toBe(true);
	}
});

function installVideoFrames(): void {
	setRendererVideoCache({
		getExactFrameAt: async () => ({
			kind: "external",
			source: {} as CanvasImageSource,
			width: 1920,
			height: 1080,
			timestamp: 0,
		}),
		releaseSourceOwner: () => {},
		hasSecondaryTrack: () => false,
		getFrameAt: async () => ({
			kind: "external",
			source: {} as CanvasImageSource,
			width: 1920,
			height: 1080,
			timestamp: 0,
		}),
	});
}

function videoAsset(id: string): MediaAsset {
	return {
		id,
		name: `${id}.mp4`,
		type: "video",
		size: 1,
		lastModified: 0,
		width: 1920,
		height: 1080,
		duration: 5,
		fps: 30,
		source: { kind: "file", file: new File([], `${id}.mp4`) },
	};
}

const emptyScene = {
	id: "scene-1",
	name: "Empty",
	isMain: true,
	tracks: {
		main: { id: "main", name: "Main", type: "video", elements: [] },
		overlay: [],
	},
	bookmarks: [],
	createdAt: "1970-01-01T00:00:00.000Z",
	updatedAt: "1970-01-01T00:00:00.000Z",
};
const document = {
	projectId: "p",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "p",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.4.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 1,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
	renderSettings: {
		width: 1920,
		height: 1080,
		background: { type: "color", color: "#336699" },
	},
	scenes: [
		{
			sceneId: "scene-1",
			ownerFeatureId: "rimecut.timeline",
			payloadSchemaVersion: 1,
			payloadHash: "0".repeat(64),
			payload: emptyScene,
		},
	],
} satisfies ProjectDocument;
const request = {
	sessionId: "s",
	surfaceId: "preview",
	sceneId: "scene-1",
	timeMicroseconds: 0,
	width: 1920,
	height: 1080,
	sources: [],
} satisfies SessionRenderRequest;

test("evaluates empty scene into a real compositor clear frame", async () => {
	const prepared = await evaluateWorkerFrame(document, request, []);
	expect(prepared.frame.items).toEqual([]);
	expect(prepared.frame.clear.color).toEqual([
		0x33 / 255,
		0x66 / 255,
		0x99 / 255,
		1,
	]);
});

test("rejects malformed scene metadata instead of IPC fallback", async () => {
	const malformed: ProjectDocument = {
		...document,
		scenes: [{ ...document.scenes[0], payload: { id: "bad" } }],
	};
	await expect(evaluateWorkerFrame(malformed, request, [])).rejects.toThrow(
		"scene payload is not a portable TScene",
	);
});

test("evaluates a nonempty scene without a Window global", async () => {
	const originalWindow = Reflect.get(globalThis, "window");
	Reflect.deleteProperty(globalThis, "window");
	const nonemptyScene = sceneWithTracks({
		mainElements: [videoElement({ mediaId: "worker-video" })],
	});
	const nonemptyDocument: ProjectDocument = {
		...document,
		scenes: [
			{
				...document.scenes[0],
				payload: { ...nonemptyScene },
			},
		],
	};
	installVideoFrames();
	try {
		const prepared = await evaluateWorkerFrame(nonemptyDocument, request, [
			videoAsset("worker-video"),
		]);
		expect(prepared.frame.items).toHaveLength(1);
		expect(prepared.textures).toHaveLength(1);
	} finally {
		if (originalWindow !== undefined) {
			Reflect.set(globalThis, "window", originalWindow);
		}
	}
});

test("resolves built-in clip effects in the Worker render path", async () => {
	installVideoFrames();
	const effectedScene = sceneWithTracks({
		mainElements: [
			videoElement({
				mediaId: "effect-source",
				effects: [effect({ type: "blur", params: { intensity: 25 } })],
			}),
		],
	});
	const effectedDocument: ProjectDocument = {
		...document,
		scenes: [
			{
				...document.scenes[0],
				payload: effectedScene as unknown as Readonly<Record<string, unknown>>,
			},
		],
	};

	const prepared = await evaluateWorkerFrame(effectedDocument, request, [
		videoAsset("effect-source"),
	]);
	const layer = prepared.frame.items.find(
		(item) => item.type === "layer" && item.effectPassGroups.length > 0,
	);

	expect(layer?.type).toBe("layer");
	if (layer?.type !== "layer") throw new Error("expected rendered layer");
	expect(layer.effectPassGroups[0]?.[0]?.shader).toBe("gaussian-blur");
});

test("loads Cube project LUTs into hashed 3D texture descriptors using the Rust parser", async () => {
	installVideoFrames();
	const id = `lut-${crypto.randomUUID()}`;
	const bytes = new TextEncoder().encode(
		[
			"LUT_3D_SIZE 2",
			"0 0 0",
			"1 0 0",
			"0 1 0",
			"1 1 0",
			"0 0 1",
			"1 0 1",
			"0 1 1",
			"1 1 1",
		].join("\n"),
	);
	const file = new File([bytes], "worker.cube");
	const metadata = {
		id,
		name: "worker",
		format: "cube-3d" as const,
		byteLength: bytes.byteLength,
		sha256: Array.from(
			new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
			(byte) => byte.toString(16).padStart(2, "0"),
		).join(""),
		createdAt: 0,
	};
	const originalLoad = storageService.loadLutAsset;
	storageService.loadLutAsset = async () => ({ metadata, file });
	try {
		const scene = sceneWithTracks({
			mainElements: [
				videoElement({
					mediaId: "cube-source",
					effects: [
						effect({
							type: "effect-lut",
							params: { lutFormat: "cube-3d", lutAssetId: id, intensity: 1 },
						}),
					],
				}),
			],
		});
		const cubeDocument = {
			...document,
			scenes: [
				{
					...document.scenes[0],
					payload: scene as unknown as Readonly<Record<string, unknown>>,
				},
			],
		};
		const prepared = await evaluateWorkerFrame(cubeDocument, request, [
			videoAsset("cube-source"),
		]);
		const texture = prepared.textures.find((item) => item.kind === "lut3d");
		expect(texture?.id.endsWith(`lut3d:${id}`)).toBe(true);
		expect(texture?.contentHash).toBe(metadata.sha256);
		if (texture?.kind !== "lut3d")
			throw new Error("expected 3D LUT descriptor");
		expect(texture.data).toEqual(bytes);
		const layer = prepared.frame.items.find((item) => item.type === "layer");
		expect(layer?.type).toBe("layer");
		if (layer?.type !== "layer") throw new Error("expected LUT layer");
		expect(layer.effectPassGroups[0]?.[0]).toMatchObject({
			shader: "effect-lut-3d",
			lut3dAssetId: texture.id,
		});
		// The preload delegates this binding to the generated Rust/WASM module.
		coreWasmBindings.validateCubeLut?.(bytes);
		expect(() =>
			coreWasmBindings.validateCubeLut?.(new TextEncoder().encode("bad")),
		).toThrow();
		prepared.release();
	} finally {
		storageService.loadLutAsset = originalLoad;
	}
});

test("rejects a missing referenced Cube LUT instead of silently omitting it", async () => {
	installVideoFrames();
	const id = `lut-${crypto.randomUUID()}`;
	const originalLoad = storageService.loadLutAsset;
	storageService.loadLutAsset = async () => null;
	const scene = sceneWithTracks({
		mainElements: [
			videoElement({
				mediaId: "missing-cube-source",
				effects: [
					effect({
						type: "effect-lut",
						params: { lutFormat: "cube-3d", lutAssetId: id },
					}),
				],
			}),
		],
	});
	try {
		const missingDocument = {
			...document,
			scenes: [
				{
					...document.scenes[0],
					payload: scene as unknown as Readonly<Record<string, unknown>>,
				},
			],
		};
		await expect(
			evaluateWorkerFrame(missingDocument, request, [
				videoAsset("missing-cube-source"),
			]),
		).rejects.toThrow(id);
	} finally {
		storageService.loadLutAsset = originalLoad;
	}
});

test("ignores disabled and inactive Cube references and rejects absent IDs", async () => {
	installVideoFrames();
	const originalLoad = storageService.loadLutAsset;
	let loads = 0;
	storageService.loadLutAsset = async () => {
		loads++;
		return null;
	};
	try {
		for (const enabled of [false, true]) {
			const scene = sceneWithTracks({
				mainElements: [
					videoElement({
						mediaId: "unused-cube",
						startTime: enabled ? mt(120_000) : mt(0),
						effects: [
							effect({
								type: "effect-lut",
								enabled,
								params: { lutFormat: "cube-3d", lutAssetId: "lut-unused" },
							}),
						],
					}),
				],
			});
			const prepared = await evaluateWorkerFrame(
				{
					...document,
					scenes: [{ ...document.scenes[0], payload: { ...scene } }],
				},
				request,
				[videoAsset("unused-cube")],
			);
			try {
				expect(
					prepared.textures.some((texture) => texture.kind === "lut3d"),
				).toBe(false);
			} finally {
				prepared.release();
			}
		}
		expect(loads).toBe(0);
		const scene = sceneWithTracks({
			mainElements: [
				videoElement({
					mediaId: "missing-id",
					effects: [
						effect({ type: "effect-lut", params: { lutFormat: "cube-3d" } }),
					],
				}),
			],
		});
		await expect(
			evaluateWorkerFrame(
				{
					...document,
					scenes: [{ ...document.scenes[0], payload: { ...scene } }],
				},
				request,
				[videoAsset("missing-id")],
			),
		).rejects.toThrow("project asset ID");
	} finally {
		storageService.loadLutAsset = originalLoad;
	}
});

test("loads Cube LUT assets introduced by preview element patches", async () => {
	installVideoFrames();
	const id = `lut-${crypto.randomUUID()}`;
	const bytes = new TextEncoder().encode(
		[
			"LUT_3D_SIZE 2",
			"0 0 0",
			"1 0 0",
			"0 1 0",
			"1 1 0",
			"0 0 1",
			"1 0 1",
			"0 1 1",
			"1 1 1",
		].join("\n"),
	);
	const file = new File([bytes], "preview.cube");
	const metadata = {
		id,
		name: "preview",
		format: "cube-3d" as const,
		byteLength: bytes.byteLength,
		sha256: Array.from(
			new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
			(byte) => byte.toString(16).padStart(2, "0"),
		).join(""),
		createdAt: 0,
	};
	const originalLoad = storageService.loadLutAsset;
	const loads: string[] = [];
	storageService.loadLutAsset = async ({ id: requestedId }) => {
		loads.push(requestedId);
		return requestedId === id ? { metadata, file } : null;
	};
	const element = videoElement({
		id: "preview-cube",
		mediaId: "preview-source",
	});
	const scene = sceneWithTracks({ mainElements: [element] });
	const patchedDocument = {
		...document,
		scenes: [
			{
				...document.scenes[0],
				payload: scene as unknown as Readonly<Record<string, unknown>>,
			},
		],
	};
	installVideoFrames();
	try {
		const prepared = await evaluateWorkerFrame(
			patchedDocument,
			{
				...request,
				previewElementPatches: [
					{
						elementId: element.id,
						patch: {
							effects: [
								effect({
									type: "effect-lut",
									params: { lutFormat: "cube-3d", lutAssetId: id },
								}),
							],
						},
					},
				],
			},
			[videoAsset("preview-source")],
		);
		expect(loads).toContain(id);
		expect(
			prepared.textures.some(
				(item) => item.kind === "lut3d" && item.id.endsWith(`lut3d:${id}`),
			),
		).toBe(true);
		prepared.release();
	} finally {
		storageService.loadLutAsset = originalLoad;
	}
});

test("loads and resolves LUT assets without a Window Image constructor", async () => {
	installVideoFrames();
	const lutPath = `/effects/luts/test-worker-lut-${crypto.randomUUID()}.png`;
	const originalImage = Reflect.get(globalThis, "Image");
	const originalFetch = globalThis.fetch;
	const originalCreateImageBitmap = globalThis.createImageBitmap;
	Reflect.deleteProperty(globalThis, "Image");
	globalThis.fetch = Object.assign(
		async () => new Response(new Blob([new Uint8Array([1])])),
		{ preconnect: () => undefined },
	);
	globalThis.createImageBitmap = async () =>
		({ width: 512, height: 512 }) as ImageBitmap;
	try {
		await loadImageSource(lutPath);
		const lutScene = sceneWithTracks({
			mainElements: [
				videoElement({
					mediaId: "lut-source",
					effects: [
						effect({
							type: "effect-lut",
							params: { lutFile: lutPath, intensity: 1 },
						}),
					],
				}),
			],
		});
		const lutDocument: ProjectDocument = {
			...document,
			scenes: [
				{
					...document.scenes[0],
					payload: lutScene as unknown as Readonly<Record<string, unknown>>,
				},
			],
		};

		const prepared = await evaluateWorkerFrame(lutDocument, request, [
			videoAsset("lut-source"),
		]);
		const lutLayer = prepared.frame.items.find(
			(item) => item.type === "layer" && item.effectPassGroups.length > 0,
		);

		expect(lutLayer?.type).toBe("layer");
		if (lutLayer?.type !== "layer") throw new Error("expected LUT layer");
		expect(lutLayer.effectPassGroups[0]?.[0]?.shader).toBe("effect-lut");
	} finally {
		globalThis.fetch = originalFetch;
		globalThis.createImageBitmap = originalCreateImageBitmap;
		if (originalImage !== undefined)
			Reflect.set(globalThis, "Image", originalImage);
	}
});

test("resolves built-in transitions in the Worker render path", async () => {
	installVideoFrames();
	const first = videoElement({ id: "clip-a", mediaId: "missing-a" });
	const second = videoElement({
		id: "clip-b",
		mediaId: "missing-b",
		startTime: mt(4),
	});
	const transitionedScene = sceneWithTracks({
		mainElements: [first, second],
	});
	transitionedScene.tracks.main.transitions = [
		{
			id: "transition-1",
			type: "transition-fade",
			elementAId: first.id,
			elementBId: second.id,
			duration: mt(1),
			params: {},
			enabled: true,
		},
	];
	const transitionedDocument: ProjectDocument = {
		...document,
		scenes: [
			{
				...document.scenes[0],
				payload: transitionedScene as unknown as Readonly<
					Record<string, unknown>
				>,
			},
		],
	};

	const prepared = await evaluateWorkerFrame(
		transitionedDocument,
		{ ...request, timeMicroseconds: 4_500_000 },
		[videoAsset("missing-a"), videoAsset("missing-b")],
	);

	expect(prepared.frame.items.some((item) => item.type === "transition")).toBe(
		true,
	);
});

test("prepares and emits the flat gyro stabilization pass in the Worker", async () => {
	const params = { "gyro.enabled": true };
	const nonemptyScene = sceneWithTracks({
		mainElements: [videoElement({ mediaId: "gyro", params })],
	});
	const nonemptyDocument: ProjectDocument = {
		...document,
		scenes: [
			{
				...document.scenes[0],
				payload: nonemptyScene as unknown as Readonly<Record<string, unknown>>,
			},
		],
	};
	const calls: string[] = [];
	setRendererVideoCache({
		getExactFrameAt: async () => ({
			kind: "external",
			source: {} as CanvasImageSource,
			width: 1920,
			height: 1080,
			timestamp: 0,
		}),
		releaseSourceOwner: () => {},
		hasSecondaryTrack: () => false,
		getFrameAt: async () => ({
			kind: "external",
			source: {} as CanvasImageSource,
			width: 1920,
			height: 1080,
			timestamp: 0,
		}),
	});
	const prepared = await evaluateWorkerFrame(
		nonemptyDocument,
		{ ...request, timeMicroseconds: 2_000_000 },
		[
			{
				id: "gyro",
				name: "gyro.mp4",
				type: "video",
				size: 1,
				lastModified: 0,
				width: 1920,
				height: 1080,
				duration: 5,
				fps: 30,
				gyro: { hasImu: false, hasQuaternions: true },
				source: { kind: "file", file: new File([], "gyro.mp4") },
			},
		],
		{
			prepare: async (assetId, _asset, _params, timestampUs) => {
				calls.push(`prepare:${assetId}:${timestampUs}`);
			},
			frameContribution: () => ({
				preTransformPasses: [
					{ shader: "gyro-undistort-stabilize", packedParams: [] },
				],
			}),
		},
	);

	expect(calls).toEqual(["prepare:gyro:2000000"]);
	const stabilizedLayer = prepared.frame.items.find(
		(item) =>
			item.type === "layer" &&
			item.preTransformPasses?.[0]?.shader === "gyro-undistort-stabilize",
	);
	expect(stabilizedLayer).toBeDefined();
});

test("emits the Direct panorama pass with the paired rear frame in the Worker", async () => {
	const params = { "panorama.mode": "little-planet" };
	const panoramaScene = sceneWithTracks({
		mainElements: [
			videoElement({ id: "pano-element", mediaId: "pano", params }),
		],
	});
	const panoramaDocument: ProjectDocument = {
		...document,
		scenes: [
			{
				...document.scenes[0],
				payload: panoramaScene as unknown as Readonly<Record<string, unknown>>,
			},
		],
	};
	setRendererVideoCache({
		getExactFrameAt: async () => ({
			kind: "external",
			source: {} as CanvasImageSource,
			width: 3840,
			height: 1920,
			timestamp: 1,
		}),
		releaseSourceOwner: () => {},
		hasSecondaryTrack: () => false,
		getFrameAt: async () => ({
			kind: "external",
			source: {} as CanvasImageSource,
			width: 3840,
			height: 1920,
			timestamp: 1,
		}),
	});
	const rear = {
		kind: "external" as const,
		source: {} as CanvasImageSource,
		width: 3840,
		height: 1920,
		timestamp: 1,
	};
	const prepared = await evaluateWorkerFrame(
		panoramaDocument,
		request,
		[
			{
				id: "pano",
				name: "clip.OSV",
				type: "video",
				size: 1,
				lastModified: 0,
				width: 3840,
				height: 1920,
				duration: 5,
				fps: 30,
				panoramic: {
					projection: "fisheye",
					needsStitching: true,
					sourceDevice: "dji",
					trackCount: 2,
				},
				source: { kind: "file", file: new File([], "clip.OSV") },
			},
		],
		undefined,
		{
			frameContribution: (context) => ({
				preTransformPassResolver: (input: { elementLocalTime: number }) => [
					{
						shader: "panorama-direct",
						packedParams: [
							context.resolveParam("panorama.fov", input.elementLocalTime, 60),
							context.resolveParam("panorama.pan", input.elementLocalTime, 0),
							context.resolveParam("panorama.tilt", input.elementLocalTime, 0),
						],
						auxTextureId: "pano-rear:pano",
						auxTextureSource: rear,
					},
				],
			}),
		},
		[["pano-element", { fov: 35, pan: 42, tilt: -11 }]],
	);

	const panoramaLayer = prepared.frame.items.find(
		(item) =>
			item.type === "layer" &&
			item.preTransformPasses?.[0]?.shader === "panorama-direct",
	);
	expect(panoramaLayer).toBeDefined();
	expect(
		panoramaLayer && "preTransformPasses" in panoramaLayer
			? panoramaLayer.preTransformPasses?.[0]?.packedParams
			: undefined,
	).toEqual([35, 42, -11]);
	// Prepared ids carry the surface namespace; the Rust-side id stays last.
	expect(
		prepared.textures.some((texture) => texture.id.endsWith("pano-rear:pano")),
	).toBe(true);
});

test("Worker preview text edits affect only the rendered frame, not the project snapshot", async () => {
	const originalCanvas = globalThis.OffscreenCanvas;
	class MeasurementCanvas {
		getContext() {
			return {
				save() {},
				restore() {},
				measureText(content: string) {
					return {
						width: content.length * 10,
						actualBoundingBoxAscent: 8,
						actualBoundingBoxDescent: 2,
					};
				},
			};
		}
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: MeasurementCanvas,
	});
	const originalText = textElement({
		id: "title",
		params: { content: "Before", fontSize: 48 },
	});
	const scene = sceneWithTracks({
		overlayTracks: [textTrack({ elements: [originalText] })],
	});
	const sceneDocument: ProjectDocument = {
		...document,
		scenes: [
			{
				...document.scenes[0],
				sceneId: scene.id,
				payload: scene as unknown as Readonly<Record<string, unknown>>,
			},
		],
	};
	const frameRequest = { ...request, sceneId: scene.id };
	const renderedContent = async (
		previewElementPatches?: readonly {
			elementId: string;
			trackId?: string;
			patch: Readonly<Partial<TextElement>>;
		}[],
	) => {
		const prepared = await evaluateWorkerFrame(
			sceneDocument,
			{ ...frameRequest, previewElementPatches },
			[],
		);
		for (const texture of prepared.textures) {
			if (texture.kind !== "rendered") continue;
			if (texture.recipe?.kind === "text") return texture.recipe;
		}
		return undefined;
	};
	try {
		await expect(renderedContent()).resolves.toMatchObject({
			kind: "text",
			content: "Before",
		});
		await expect(
			renderedContent([
				{
					elementId: "title",
					patch: { params: { ...originalText.params, content: "After" } },
				},
			]),
		).resolves.toMatchObject({ kind: "text", content: "After" });
		await expect(
			renderedContent([
				{
					trackId: "other-track",
					elementId: "title",
					patch: {
						params: { ...originalText.params, content: "Must not leak" },
					},
				},
			]),
		).resolves.toMatchObject({ kind: "text", content: "Before" });
		await expect(
			renderedContent([
				{
					trackId: scene.tracks.overlay[0].id,
					elementId: "title",
					patch: { params: { ...originalText.params, content: "Qualified" } },
				},
			]),
		).resolves.toMatchObject({ kind: "text", content: "Qualified" });
		await expect(renderedContent()).resolves.toMatchObject({
			kind: "text",
			content: "Before",
		});
		expect(originalText.params.content).toBe("Before");
	} finally {
		if (originalCanvas)
			Object.defineProperty(globalThis, "OffscreenCanvas", {
				configurable: true,
				value: originalCanvas,
			});
		else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
	}
});

test("Worker preview element patches update the rendered layer without touching the project snapshot", async () => {
	const originalCanvas = globalThis.OffscreenCanvas;
	class MeasurementCanvas {
		getContext() {
			return {
				save() {},
				restore() {},
				measureText(content: string) {
					return {
						width: content.length * 10,
						actualBoundingBoxAscent: 8,
						actualBoundingBoxDescent: 2,
					};
				},
			};
		}
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: MeasurementCanvas,
	});
	// Mask/transform gesture previews patch `masks`/`params` on the
	// element; the Worker must re-evaluate the patched state instead of
	// the committed snapshot, or the preview canvas keeps the pre-drag
	// pixels until the commit lands.
	const element = videoElement({
		id: "moved",
		mediaId: "moved-media",
	});
	const scene = sceneWithTracks({
		mainElements: [element],
	});
	const sceneDocument: ProjectDocument = {
		...document,
		scenes: [
			{
				...document.scenes[0],
				sceneId: scene.id,
				payload: scene as unknown as Readonly<Record<string, unknown>>,
			},
		],
	};
	installVideoFrames();
	const layerTransform = (patches?: readonly WorkerPreviewElementPatch[]) =>
		evaluateWorkerFrame(
			sceneDocument,
			{
				...request,
				sceneId: scene.id,
				previewElementPatches: patches,
			},
			[videoAsset("moved-media")],
		).then((result) => {
			for (const item of result.frame.items) {
				if (
					item.type === "layer" &&
					result.textures.some(
						(texture) =>
							texture.kind === "external" && texture.id === item.textureId,
					)
				) {
					return { x: item.transform.centerX, y: item.transform.centerY };
				}
			}
			return undefined;
		});
	try {
		const committed = await layerTransform();
		expect(committed).toBeDefined();
		const dragged = await layerTransform([
			{
				elementId: "moved",
				patch: {
					params: {
						...element.params,
						"transform.positionX": 100,
						"transform.positionY": 50,
					},
				},
			},
		]);
		expect(dragged).toBeDefined();
		expect(dragged?.x).not.toBe(committed?.x);
		expect(dragged?.y).not.toBe(committed?.y);
		expect(element.params["transform.positionX"]).toBeUndefined();
	} finally {
		setRendererVideoCache(null);
		if (originalCanvas) {
			Object.defineProperty(globalThis, "OffscreenCanvas", {
				configurable: true,
				value: originalCanvas,
			});
		} else {
			Reflect.deleteProperty(globalThis, "OffscreenCanvas");
		}
	}
});
