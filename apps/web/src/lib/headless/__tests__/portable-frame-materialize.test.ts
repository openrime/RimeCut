import { afterEach, beforeEach, expect, test } from "bun:test";
import type {
	FrameDescriptor,
	TextureUploadDescriptor,
} from "@/services/renderer/compositor/types";
import {
	createPortableTextureUploader,
	materializePortablePreparedFrame,
	toPortablePreparedFrame,
	type PortableMaterializeReport,
	type PortableTextureRecipe,
	type PortableTextureSink,
} from "../portable-frame";

function textureHandle(texture: PortableTextureRecipe | undefined): string {
	const id = texture && "textureId" in texture ? texture.textureId : undefined;
	if (typeof id !== "string")
		throw new Error("Expected an uploaded native texture");
	return id;
}

class FakeContext {
	readonly pixels: Uint8ClampedArray;
	constructor(
		readonly width: number,
		readonly height: number,
	) {
		this.pixels = new Uint8ClampedArray(width * height * 4);
	}
	clearRect() {
		this.pixels.fill(0);
	}
	drawImage() {}
	putImageData() {}
	getImageData(_x: number, _y: number, width: number, height: number) {
		return { data: this.pixels, width, height };
	}
}

class FakeCanvas {
	readonly context: FakeContext;
	constructor(
		readonly width: number,
		readonly height: number,
	) {
		this.context = new FakeContext(width, height);
	}
	getContext() {
		return this.context;
	}
}

let originalOffscreenCanvas: PropertyDescriptor | undefined;

beforeEach(() => {
	originalOffscreenCanvas = Object.getOwnPropertyDescriptor(
		globalThis,
		"OffscreenCanvas",
	);
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		writable: true,
		value: FakeCanvas,
	});
});

afterEach(() => {
	if (originalOffscreenCanvas)
		Object.defineProperty(
			globalThis,
			"OffscreenCanvas",
			originalOffscreenCanvas,
		);
	else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
});

const frame = (textureId: string): FrameDescriptor => ({
	width: 32,
	height: 16,
	clear: { color: [0, 0, 0, 1] },
	time: 12,
	items: [
		{
			type: "layer",
			textureId,
			transform: {
				centerX: 16,
				centerY: 8,
				width: 32,
				height: 16,
				rotationDegrees: 0,
				flipX: false,
				flipY: false,
			},
			opacity: 1,
			blendMode: "normal",
			effectPassGroups: [],
			mask: null,
		},
	],
});

const bitmapTexture = (
	id: string,
	overrides: Partial<
		Extract<TextureUploadDescriptor, { kind: "rendered" }>
	> = {},
): Extract<TextureUploadDescriptor, { kind: "rendered" }> => ({
	kind: "rendered",
	id,
	contentHash: `${id}-pixels`,
	width: 32,
	height: 16,
	draw: () => undefined,
	...overrides,
});

test("bitmap-only textures cross as binary uploads and render payload stays data", async () => {
	const uploads: {
		textureId: string;
		width: number;
		height: number;
		rgba: Uint8Array;
	}[] = [];
	const prepared = await materializePortablePreparedFrame(
		frame("gauge"),
		[bitmapTexture("gauge")],
		{
			namespace: "session-1",
			uploader: {
				async upload(request) {
					uploads.push(request);
					return {
						textureId: request.textureId,
						created: true,
						uploaded: true,
					};
				},
				async release() {},
			},
		},
	);
	expect(uploads).toHaveLength(1);
	expect(uploads[0]?.width).toBe(32);
	expect(uploads[0]?.height).toBe(16);
	expect(uploads[0]?.rgba.byteLength).toBe(32 * 16 * 4);
	const textureId = uploads[0]?.textureId;
	expect(textureId?.startsWith("session-1:gauge:")).toBe(true);
	expect(prepared.textures).toEqual([
		{ kind: "native-texture", id: "gauge", textureId, width: 32, height: 16 },
	]);
	expect(prepared.frame.items[0]).toMatchObject({
		type: "layer",
		textureId,
	});
	// Opaque rewrite: unrelated frame fields survive exactly.
	expect(prepared.frame.time).toBe(12);
	expect(prepared.frame.clear).toEqual({ color: [0, 0, 0, 1] });
	// No pixels in the serializable payload, only the native handle.
	const serialized = JSON.stringify(prepared);
	expect(serialized).not.toContain("rgba");
	expect(serialized.length).toBeLessThan(2_000);
	expect(prepared.textures.some((texture) => "draw" in texture)).toBe(false);
});

test("content-hashed bitmaps upload once and reuse the same native texture", async () => {
	let uploads = 0;
	const uploader = createPortableTextureUploader({
		async upload() {
			uploads++;
		},
	});
	const reports: PortableMaterializeReport[] = [];
	const options = {
		uploader,
		namespace: "session-2",
		report: (report: PortableMaterializeReport) => reports.push(report),
	};
	const first = await materializePortablePreparedFrame(
		frame("sticker"),
		[bitmapTexture("sticker")],
		options,
	);
	const second = await materializePortablePreparedFrame(
		frame("sticker"),
		[bitmapTexture("sticker")],
		options,
	);
	expect(uploads).toBe(1);
	expect(second.textures).toEqual(first.textures);
	expect(reports[0]?.uploads).toBe(1);
	expect(reports[1]?.uploads).toBe(0);
	expect(reports[1]?.reused).toBe(1);
});

test("failed frames release only textures this attempt created", async () => {
	const released: string[] = [];
	const sink: PortableTextureSink = {
		async upload() {},
		async release(textureId) {
			released.push(textureId);
		},
	};
	const uploader = createPortableTextureUploader(sink);
	const options = { uploader, namespace: "session-3" };
	const stable = bitmapTexture("stable");
	await materializePortablePreparedFrame(frame("stable"), [stable], options);
	const invalid = bitmapTexture("invalid", { width: 0 });
	await expect(
		materializePortablePreparedFrame(
			frame("stable"),
			[stable, bitmapTexture("fresh"), invalid],
			options,
		),
	).rejects.toThrow("invalid upload dimensions");
	const freshId = "session-3:fresh:";
	expect(released).toHaveLength(1);
	expect(released[0]?.startsWith(freshId)).toBe(true);
	// The previously retained texture is still cached for the next frame.
	const next = await materializePortablePreparedFrame(
		frame("stable"),
		[stable],
		options,
	);
	expect(next.textures[0]).toMatchObject({ kind: "native-texture" });
});

test("source-identity bitmaps reuse by source and overwrite a stable id otherwise", async () => {
	let uploads = 0;
	const uploader = createPortableTextureUploader({
		async upload() {
			uploads++;
		},
	});
	const source = {} as unknown as CanvasImageSource;
	const external: TextureUploadDescriptor = {
		kind: "external",
		id: "template",
		source,
		width: 32,
		height: 16,
	};
	const options = { uploader, namespace: "session-4" };
	const first = await materializePortablePreparedFrame(
		frame("template"),
		[external],
		options,
	);
	const second = await materializePortablePreparedFrame(
		frame("template"),
		[external],
		options,
	);
	expect(uploads).toBe(1);
	expect(second.textures).toEqual(first.textures);
	const stableId = textureHandle(first.textures[0]);
	expect(stableId).toBe("session-4:template");

	const changed: TextureUploadDescriptor = {
		...external,
		source: {} as unknown as CanvasImageSource,
	};
	const third = await materializePortablePreparedFrame(
		frame("template"),
		[changed],
		options,
	);
	expect(uploads).toBe(2);
	expect(textureHandle(third.textures[0])).toBe(stableId);
});

test("explicit release drops the cached texture and re-uploads it", async () => {
	let uploads = 0;
	const released: string[] = [];
	const uploader = createPortableTextureUploader({
		async upload() {
			uploads++;
		},
		async release(textureId) {
			released.push(textureId);
		},
	});
	const texture = bitmapTexture("gauge");
	const options = { uploader, namespace: "session-5" };
	const first = await materializePortablePreparedFrame(
		frame("gauge"),
		[texture],
		options,
	);
	const textureId = textureHandle(first.textures[0]) ?? "";
	await uploader.release(textureId);
	expect(released).toEqual([textureId]);
	await materializePortablePreparedFrame(frame("gauge"), [texture], options);
	expect(uploads).toBe(2);
});

test("superseded content-hashed uploads are released on the next frame", async () => {
	const released: string[] = [];
	const uploader = createPortableTextureUploader({
		async upload() {},
		async release(textureId) {
			released.push(textureId);
		},
	});
	const options = { uploader, namespace: "session-6" };
	const first = await materializePortablePreparedFrame(
		frame("gauge"),
		[bitmapTexture("gauge", { contentHash: "state-1" })],
		options,
	);
	const firstId = textureHandle(first.textures[0]);
	await materializePortablePreparedFrame(
		frame("gauge"),
		[bitmapTexture("gauge", { contentHash: "state-2" })],
		options,
	);
	expect(released).toEqual([firstId]);
});

test("scope disposal releases every texture the scope still owns", async () => {
	const released: string[] = [];
	const uploader = createPortableTextureUploader({
		async upload() {},
		async release(textureId) {
			released.push(textureId);
		},
	});
	const options = { uploader, namespace: "session-7" };
	const prepared = await materializePortablePreparedFrame(
		frame("gauge"),
		[bitmapTexture("gauge"), bitmapTexture("sticker")],
		options,
	);
	await uploader.disposeScope?.("session-7");
	expect(released.sort()).toEqual(
		prepared.textures.map((texture) => textureHandle(texture)).sort(),
	);
	expect(released).toHaveLength(2);
});

test("data-only textures still use the pure synchronous helper", () => {
	const native: TextureUploadDescriptor = {
		kind: "native-texture",
		id: "video",
		textureId: "gpu-video",
		width: 32,
		height: 16,
	};
	const prepared = toPortablePreparedFrame(frame("video"), [native]);
	expect(prepared.frame.items[0]).toMatchObject({ textureId: "gpu-video" });
	expect(prepared.textures).toEqual([
		{
			kind: "native-texture",
			id: "video",
			textureId: "gpu-video",
			width: 32,
			height: 16,
		},
	]);
});
