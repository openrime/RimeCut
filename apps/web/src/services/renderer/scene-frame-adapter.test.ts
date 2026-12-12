import { expect, test } from "bun:test";
import {
	buildSceneFrame,
	materializeSceneFrameOutput,
	type SceneFrameOutput,
} from "./scene-frame-adapter";
import { TextureRecipeRasterizer } from "rimecut-wasm";
import { toPortablePreparedFrame } from "@/lib/headless/portable-frame";
import type { GraphicElement } from "@/lib/timeline/types";
import {
	graphicTrack,
	mt,
	sceneWithTracks,
	textElement,
	textTrack,
} from "@/test-utils/factories";

test("scene-frame adapter returns the Rust descriptor without rebuilding geometry", async () => {
	const prepared = await buildSceneFrame(
		{
			payload: {
				id: "scene-1",
				tracks: {
					main: { id: "main", type: "video", elements: [] },
					overlay: [],
				},
			},
			time: 0,
			width: 1280,
			height: 720,
			background: { type: "color", color: "#336699" },
			media: {},
			contributions: {},
		},
		{
			source: async () => {
				throw new Error("empty scene requests no source textures");
			},
		},
	);

	expect(prepared.frame.width).toBe(1280);
	expect(prepared.frame.height).toBe(720);
	expect(prepared.frame.items).toEqual([]);
	expect(prepared.frame.clear.color).toEqual([
		0x33 / 255,
		0x66 / 255,
		0x99 / 255,
		1,
	]);
	expect(prepared.textures).toEqual([]);
	expect(prepared.diagnostics).toEqual([]);
	expect(prepared.audio).toEqual([]);
});

test("portable text renders the same background, decoration and animation pixels", async () => {
	const rasterizer = new TextureRecipeRasterizer(new Uint8Array(0));
	let originalPixels: Uint8Array = new Uint8Array(0);
	try {
		const prepared = await buildSceneFrame(
			{
				payload: sceneWithTracks({
					overlayTracks: [
						textTrack({
							elements: [
								textElement({
									id: "styled-title",
									params: {
										content: "Styled",
										fontFamily: "Noto Sans",
										fontSize: 20,
										textDecoration: "underline",
										"background.enabled": true,
										"background.color": "#0000ff",
										"background.paddingX": 3,
										"background.paddingY": 3,
									},
									textAnimation: {
										entrance: {
											type: "fade-per-char",
											duration: 60_000,
											stagger: 12_000,
											unit: "character",
											easing: [0, 0, 1, 1],
										},
									},
								}),
							],
						}),
					],
				}),
				time: 12_000,
				width: 160,
				height: 90,
			},
			{
				source: async () => {
					throw new Error("Text must not request decoded media");
				},
				rasterizer: {
					rasterizeJson(recipe) {
						originalPixels = rasterizer.rasterizeJson(recipe);
						return originalPixels;
					},
				},
			},
		);
		const portable = toPortablePreparedFrame(prepared.frame, prepared.textures);
		const portablePixels = rasterizer.rasterizeJson(
			JSON.stringify(portable.textures[0]),
		);
		let mismatchedChannels = 0;
		for (let index = 0; index < originalPixels.length; index++) {
			if (originalPixels[index] !== portablePixels[index]) mismatchedChannels++;
		}
		expect(mismatchedChannels).toBe(0);
	} finally {
		rasterizer.free();
	}
});

test("a transformed mask keeps the shared rasterizer recipe across the portable boundary", async () => {
	const rasterizer = new TextureRecipeRasterizer(new Uint8Array(0));
	try {
		const nativePixels: { value: Uint8Array | null } = { value: null };
		const output: SceneFrameOutput = {
			frame: {
				width: 160,
				height: 90,
				clear: { color: [0, 0, 0, 0] },
				items: [],
				time: 0,
			},
			textures: [
				{
					id: "mask:clip/mask",
					kind: "mask-shape",
					occurrenceId: "clip",
					width: 160,
					height: 90,
					recipe: {
						kind: "mask-shape",
						shape: "rectangle",
						width: 160,
						height: 90,
						transform: {
							centerX: 80,
							centerY: 45,
							width: 96,
							height: 54,
							rotationDegrees: 15,
							flipX: false,
							flipY: false,
						},
						x: 48,
						y: 27,
						maskWidth: 96,
						maskHeight: 54,
						rotationDegrees: 0,
						scale: 1,
						strokeWidth: 0,
						strokeColor: "#ffffff",
						strokeAlign: "center",
						closed: true,
						// Rust's scene builder serializes an absent freeform path as null.
						path: null,
					},
				},
			],
			diagnostics: [],
			audio: [],
		};
		const prepared = await materializeSceneFrameOutput(output, {
			source: async () => {
				throw new Error("A mask must not request decoded media");
			},
			rasterizer: {
				rasterizeJson(recipeJson) {
					const pixels = rasterizer.rasterizeJson(recipeJson);
					nativePixels.value = pixels;
					return pixels;
				},
			},
		});
		const portable = toPortablePreparedFrame(prepared.frame, prepared.textures);
		// The Tauri boundary sees exactly what JSON IPC transports.
		const serialized = JSON.parse(
			JSON.stringify(portable.textures[0]),
		) as Record<string, unknown>;
		expect(serialized.kind).toBe("mask-shape");
		expect(serialized.shape).toBe("rectangle");
		expect(serialized.transform).toEqual(output.textures[0].recipe?.transform);
		expect(serialized.maskWidth).toBe(96);
		expect(serialized.maskHeight).toBe(54);
		expect(serialized.scale).toBe(1);
		expect(serialized.closed).toBe(true);
		// A null freeform path must not drop the whole recipe, and the native
		// rasterizer defaults the absent path to empty.
		expect(serialized.path).toBeUndefined();
		const native = nativePixels.value;
		if (!native) throw new Error("Rasterizer did not run for the mask recipe");
		expect(rasterizer.rasterizeJson(JSON.stringify(serialized))).toEqual(
			native,
		);
	} finally {
		rasterizer.free();
	}
});

test("an unchanged matte mask is rasterized once, not per frame", async () => {
	let maskCalls = 0;
	const matte = new Uint8Array(4 * 4 * 4).fill(255);
	const maskTexture = {
		id: "mask:main/e",
		kind: "mask-shape",
		occurrenceId: "main/e",
		localTime: 0,
		width: 8,
		height: 8,
		params: {},
		recipe: {
			kind: "mask-shape",
			shape: "pixelmask",
			width: 8,
			height: 8,
			x: 4,
			y: 4,
			maskWidth: 8,
			maskHeight: 8,
			matteTextureId: "matte:main/e/m",
		},
	} as const;
	const matteTexture: SceneFrameOutput["textures"][number] = {
		id: "matte:main/e/m",
		kind: "pixelmask",
		occurrenceId: "main/e",
		localTime: 0,
		width: 8,
		height: 8,
		params: { matteId: "m" },
		recipe: null as never,
		scene: null as never,
		mediaId: undefined as never,
		sourceTime: undefined as never,
	};
	const frame = () => {
		const output: SceneFrameOutput = {
			frame: {
				width: 8,
				height: 8,
				time: 0,
				clear: { color: [0, 0, 0, 0] },
				items: [],
			},
			textures: [matteTexture, maskTexture],
			diagnostics: [],
			audio: [],
		};
		return materializeSceneFrameOutput(output, {
			source: async () => {
				throw new Error("mask must not request decoded media");
			},
			pixelMask: () => ({
				id: matteTexture.id,
				rgba: matte,
				width: 4,
				height: 4,
			}),
			rasterizer: {
				rasterizeJson() {
					throw new Error("mask must use the matte path");
				},
				rasterizeMaskJson() {
					maskCalls += 1;
					return new Uint8Array(8 * 8 * 4).fill(128);
				},
			},
		});
	};
	const first = await frame();
	first.release();
	const second = await frame();
	second.release();
	expect(maskCalls).toBe(1);
});

test("a large rendered raster is scaled through the upload transform instead of clipped", async () => {
	const width = 4096;
	const height = 32;
	const cappedWidth = 2048;
	const cappedHeight = 16;
	const rgba = new Uint8Array(width * height * 4);
	// Opaque content beyond the first capped half: clipping drops it entirely,
	// while the upload scale keeps it visible at the scaled position.
	for (let y = 0; y < height; y++) {
		for (let x = 3000; x < 3200; x++) {
			const offset = (y * width + x) * 4;
			rgba[offset] = 255;
			rgba[offset + 3] = 255;
		}
	}

	const previousOffscreen = Object.getOwnPropertyDescriptor(
		globalThis,
		"OffscreenCanvas",
	);
	const previousImageData = Object.getOwnPropertyDescriptor(
		globalThis,
		"ImageData",
	);
	class FakeImageData {
		constructor(
			readonly data: Uint8ClampedArray,
			readonly width: number,
			readonly height: number,
		) {}
	}
	let surfaces = 0;
	class FakeSurface {
		image: FakeImageData | null = null;
		constructor(
			readonly width: number,
			readonly height: number,
		) {
			surfaces++;
		}
		getContext(kind: string) {
			if (kind !== "2d") return null;
			return {
				putImageData: (image: FakeImageData) => {
					this.image = image;
				},
			};
		}
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: FakeSurface,
	});
	Object.defineProperty(globalThis, "ImageData", {
		configurable: true,
		value: FakeImageData,
	});

	const destination = new Uint8ClampedArray(cappedWidth * cappedHeight * 4);
	let draws = 0;
	let targetPutImages = 0;
	const transform = {
		scaleX: 1,
		scaleY: 1,
		scale(x: number, y: number) {
			this.scaleX = x;
			this.scaleY = y;
		},
		drawImage(
			source: FakeSurface,
			_dx: number,
			_dy: number,
			_drawWidth: number,
			_drawHeight: number,
		) {
			const image = source.image;
			if (!image) throw new Error("Surface has no pixels");
			draws++;
			// Nearest-neighbour emulation of a scaled canvas destination.
			for (let y = 0; y < cappedHeight; y++) {
				for (let x = 0; x < cappedWidth; x++) {
					const sourceX = Math.min(
						source.width - 1,
						Math.floor(x / this.scaleX),
					);
					const sourceY = Math.min(
						source.height - 1,
						Math.floor(y / this.scaleY),
					);
					const sourceOffset = (sourceY * source.width + sourceX) * 4;
					destination.set(
						image.data.subarray(sourceOffset, sourceOffset + 4),
						(y * cappedWidth + x) * 4,
					);
				}
			}
		},
		putImageData(image: FakeImageData) {
			targetPutImages++;
			// putImageData ignores the CTM, so anything past the capped
			// canvas is clipped away.
			const copyWidth = Math.min(image.width, cappedWidth);
			const copyHeight = Math.min(image.height, cappedHeight);
			for (let y = 0; y < copyHeight; y++) {
				const row = y * image.width * 4;
				destination.set(
					image.data.subarray(row, row + copyWidth * 4),
					y * cappedWidth * 4,
				);
			}
		},
	};
	transform.scale(cappedWidth / width, cappedHeight / height);

	try {
		const prepared = await materializeSceneFrameOutput(
			{
				frame: {
					width,
					height,
					clear: { color: [0, 0, 0, 0] },
					items: [],
					time: 0,
				},
				textures: [
					{
						id: "mask:clip/wide",
						kind: "mask-shape",
						occurrenceId: "clip",
						width,
						height,
						recipe: {
							kind: "mask-shape",
							shape: "rectangle",
							width,
							height,
							transform: {
								centerX: width / 2,
								centerY: height / 2,
								width,
								height,
								rotationDegrees: 0,
								flipX: false,
								flipY: false,
							},
							x: width / 2,
							y: height / 2,
							maskWidth: width,
							maskHeight: height,
						},
					},
				],
				diagnostics: [],
				audio: [],
			},
			{
				source: async () => {
					throw new Error("A mask must not request decoded media");
				},
				rasterizer: { rasterizeJson: () => rgba },
			},
		);
		const descriptor = prepared.textures[0];
		if (descriptor.kind !== "rendered") {
			throw new Error("Expected a rendered mask texture");
		}
		const target = transform as unknown as CanvasRenderingContext2D;
		descriptor.draw(target);
		descriptor.draw(target);
		prepared.release();
	} finally {
		if (previousOffscreen)
			Object.defineProperty(globalThis, "OffscreenCanvas", previousOffscreen);
		else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
		if (previousImageData)
			Object.defineProperty(globalThis, "ImageData", previousImageData);
		else Reflect.deleteProperty(globalThis, "ImageData");
	}

	expect(targetPutImages).toBe(0);
	expect(draws).toBe(2);
	// The full-resolution surface is built once per descriptor, not per draw.
	expect(surfaces).toBe(1);
	// Marker column 3000 lands at column 1500 after the 0.5 upload scale.
	const marker = (8 * cappedWidth + 1500) * 4 + 3;
	expect(destination[marker]).toBe(255);
});

test("rendered pixel surfaces release with the frame and reject late draws", async () => {
	const previousOffscreen = Object.getOwnPropertyDescriptor(
		globalThis,
		"OffscreenCanvas",
	);
	const previousImageData = Object.getOwnPropertyDescriptor(
		globalThis,
		"ImageData",
	);
	class FakeImageData {
		constructor(
			readonly data: Uint8ClampedArray,
			readonly width: number,
			readonly height: number,
		) {}
	}
	class FakeSurface {
		image: FakeImageData | null = null;
		constructor(
			public width: number,
			public height: number,
		) {
			surfaces.push(this);
		}
		getContext(kind: string) {
			if (kind !== "2d") return null;
			return {
				putImageData: (image: FakeImageData) => {
					this.image = image;
				},
			};
		}
	}
	const surfaces: FakeSurface[] = [];
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: FakeSurface,
	});
	Object.defineProperty(globalThis, "ImageData", {
		configurable: true,
		value: FakeImageData,
	});
	let draws = 0;
	const target = {
		drawImage() {
			draws++;
		},
	} as unknown as CanvasRenderingContext2D;
	const prepare = () =>
		materializeSceneFrameOutput(
			{
				frame: {
					width: 8,
					height: 8,
					clear: { color: [0, 0, 0, 0] },
					items: [],
					time: 0,
				},
				textures: [
					{
						id: "mask:clip/mask",
						kind: "mask-shape",
						occurrenceId: "clip",
						width: 8,
						height: 8,
						recipe: {
							kind: "mask-shape",
							shape: "rectangle",
							width: 8,
							height: 8,
							x: 4,
							y: 4,
							maskWidth: 8,
							maskHeight: 8,
						},
					},
				],
				diagnostics: [],
				audio: [],
			},
			{
				source: async () => {
					throw new Error("A mask must not request decoded media");
				},
				rasterizer: { rasterizeJson: () => new Uint8Array(8 * 8 * 4) },
			},
		);
	try {
		const prepared = await prepare();
		const descriptor = prepared.textures[0];
		if (descriptor.kind !== "rendered") {
			throw new Error("Expected a rendered mask texture");
		}
		descriptor.draw(target);
		expect(surfaces).toHaveLength(1);
		expect(surfaces[0].width).toBe(8);

		prepared.release();
		// The frame release zeroes and drops the adopted surface immediately.
		expect(surfaces[0].width).toBe(0);
		expect(surfaces[0].height).toBe(0);
		expect(() => descriptor.draw(target)).toThrow("was drawn after release");
		expect(draws).toBe(1);
		// Release remains idempotent.
		prepared.release();
		expect(surfaces[0].width).toBe(0);

		// A frame released before its first draw must not allocate a late
		// surface that the dead scope could never reclaim.
		const releasedBeforeDraw = await prepare();
		const lateDescriptor = releasedBeforeDraw.textures[0];
		if (lateDescriptor.kind !== "rendered") {
			throw new Error("Expected a rendered mask texture");
		}
		releasedBeforeDraw.release();
		expect(() => lateDescriptor.draw(target)).toThrow(
			"was drawn after release",
		);
		expect(surfaces).toHaveLength(1);
		expect(draws).toBe(1);
	} finally {
		if (previousOffscreen)
			Object.defineProperty(globalThis, "OffscreenCanvas", previousOffscreen);
		else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
		if (previousImageData)
			Object.defineProperty(globalThis, "ImageData", previousImageData);
		else Reflect.deleteProperty(globalThis, "ImageData");
	}
});

test("Rust graphic and CSS background recipes cross the portable boundary as data", async () => {
	const rasterizer = new TextureRecipeRasterizer(new Uint8Array(0));
	const nativePixels = new Map<string, Uint8Array>();
	try {
		const prepared = await buildSceneFrame(
			{
				payload: sceneWithTracks({
					overlayTracks: [
						graphicTrack({
							elements: [
								{
									id: "shape",
									type: "graphic",
									name: "Shape",
									definitionId: "rectangle",
									startTime: mt(0),
									duration: mt(1),
									trimStart: mt(0),
									trimEnd: mt(0),
									params: { fill: "#ff0000", cornerRadius: 20 },
									// Authored intrinsic size fixes the raster canvas.
									intrinsicWidth: 64,
									intrinsicHeight: 64,
								} as GraphicElement,
							],
						}),
					],
				}),
				time: 0,
				width: 64,
				height: 64,
				background: {
					type: "color",
					color: "linear-gradient(90deg, #ff0000 0%, #0000ff 100%)",
				},
			},
			{
				source: async () => {
					throw new Error(
						"Graphic and CSS recipes must not request decoded media",
					);
				},
				rasterizer: {
					rasterizeJson(recipeJson) {
						const pixels = rasterizer.rasterizeJson(recipeJson);
						const kind = (JSON.parse(recipeJson) as { kind: string }).kind;
						nativePixels.set(kind, pixels);
						return pixels;
					},
				},
			},
		);
		const portable = toPortablePreparedFrame(prepared.frame, prepared.textures);
		expect(portable.textures.map((texture) => texture.kind).sort()).toEqual([
			"css-background",
			"graphic",
		]);
		for (const texture of portable.textures) {
			// LUT payloads carry no pixel dimensions.
			if (texture.kind === "lut3d") continue;
			expect(texture.width).toBe(64);
			expect(texture.height).toBe(64);
			const wire = JSON.parse(JSON.stringify(texture)) as { kind: string };
			const native = nativePixels.get(wire.kind);
			if (!native) {
				throw new Error(`${wire.kind} was not rasterized by the adapter`);
			}
			// The portable JSON IS the native recipe plus its upload id, so the
			// native host produces byte-identical pixels at the same dimensions.
			expect(rasterizer.rasterizeJson(JSON.stringify(wire))).toEqual(native);
		}
		const graphic = portable.textures.find(
			(texture) => texture.kind === "graphic",
		);
		if (graphic?.kind !== "graphic") {
			throw new Error("Expected a portable graphic recipe");
		}
		expect(graphic.definitionId).toBe("rectangle");
		// Rust resolves graphic params from the authored element, so the shared
		// rasterizer-relevant fields are present and unknown element fields are
		// preserved rather than narrowed to a whitelist.
		expect(graphic.params.fill).toBe("#ff0000");
		expect(graphic.params.cornerRadius).toBe(20);
		expect(graphic.params.id).toBe("shape");
		const css = portable.textures.find(
			(texture) => texture.kind === "css-background",
		);
		if (css?.kind !== "css-background") {
			throw new Error("Expected a portable css-background recipe");
		}
		expect(css.css).toBe("linear-gradient(90deg, #ff0000 0%, #0000ff 100%)");
	} finally {
		rasterizer.free();
	}
});

test("unknown recipe fields survive while unknown kinds never fake success", async () => {
	const rasterizer = new TextureRecipeRasterizer(new Uint8Array(0));
	try {
		const output: SceneFrameOutput = {
			frame: {
				width: 32,
				height: 16,
				clear: { color: [0, 0, 0, 0] },
				items: [],
				time: 0,
			},
			textures: [
				{
					id: "source:clip:0:graphic",
					kind: "graphic",
					occurrenceId: "clip",
					width: 32,
					height: 16,
					recipe: {
						kind: "graphic",
						definitionId: "rectangle",
						params: {
							fill: "#00ff00",
							futureParam: { keep: [1, 2] },
						},
						futureField: { authored: true },
					},
				},
			],
			diagnostics: [],
			audio: [],
		};
		const prepared = await materializeSceneFrameOutput(output, {
			source: async () => {
				throw new Error("A graphic must not request decoded media");
			},
			rasterizer: {
				rasterizeJson(recipeJson) {
					return rasterizer.rasterizeJson(recipeJson);
				},
			},
		});
		const portable = toPortablePreparedFrame(prepared.frame, prepared.textures);
		const serialized = JSON.parse(
			JSON.stringify(portable.textures[0]),
		) as Record<string, unknown>;
		expect(serialized.kind).toBe("graphic");
		expect(serialized.futureField).toEqual({ authored: true });
		expect(serialized.params).toEqual({
			fill: "#00ff00",
			futureParam: { keep: [1, 2] },
		});
		expect(rasterizer.rasterizeJson(JSON.stringify(serialized))).toEqual(
			rasterizer.rasterizeJson(
				JSON.stringify({
					...(output.textures[0].recipe ?? {}),
					width: 32,
					height: 16,
				}),
			),
		);

		// A kind the shared rasterizer does not own is never cast into the
		// data-only union: transport fails loudly instead of silently dropping
		// the texture or pretending the recipe crossed.
		const unknown = await materializeSceneFrameOutput(
			{
				frame: {
					width: 32,
					height: 16,
					clear: { color: [0, 0, 0, 0] },
					items: [],
					time: 0,
				},
				textures: [
					{
						id: "source:clip:0:future",
						kind: "graphic",
						occurrenceId: "clip",
						width: 32,
						height: 16,
						recipe: { kind: "future-recipe", opaque: [1, 2] },
					},
				],
				diagnostics: [],
				audio: [],
			},
			{
				source: async () => {
					throw new Error("A recipe must not request decoded media");
				},
				rasterizer: {
					rasterizeJson: () => new Uint8Array(32 * 16 * 4),
				},
			},
		);
		const descriptor = unknown.textures[0];
		if (descriptor.kind !== "rendered") {
			throw new Error("Expected a rendered texture");
		}
		expect(descriptor.recipe).toBeUndefined();
		expect(() =>
			toPortablePreparedFrame(unknown.frame, unknown.textures),
		).toThrow("requires pixel extraction and cannot cross Tauri IPC");
		unknown.release();
	} finally {
		rasterizer.free();
	}
});

test("frame release keeps draining adopted resources after a cleanup failure", async () => {
	const order: string[] = [];
	const prepared = await materializeSceneFrameOutput(
		{
			frame: {
				width: 4,
				height: 4,
				clear: { color: [0, 0, 0, 0] },
				items: [],
				time: 0,
			},
			textures: [
				{
					id: "scene:nested",
					kind: "scene",
					occurrenceId: "template",
					width: 4,
					height: 4,
					scene: {
						frame: {
							width: 4,
							height: 4,
							clear: { color: [0, 0, 0, 0] },
							items: [],
							time: 0,
						},
						textures: [],
						diagnostics: [],
						audio: [],
					},
				},
			],
			diagnostics: [],
			audio: [],
		},
		{
			source: async () => {
				throw new Error("A nested scene must not request decoded media");
			},
			scene: async (request, _nested, own) => {
				own(() => {
					order.push("first");
				});
				own(() => {
					order.push("second");
					throw new Error("cleanup failed");
				});
				return {
					kind: "native-texture" as const,
					id: request.id,
					textureId: "gpu-token",
					width: 4,
					height: 4,
				};
			},
		},
	);
	expect(() => prepared.release()).toThrow("cleanup failed");
	// Reverse adoption order, and the failure never skips the remaining
	// adoptions; the first error is reported to the caller.
	expect(order).toEqual(["second", "first"]);
	expect(() => prepared.release()).not.toThrow();
});
