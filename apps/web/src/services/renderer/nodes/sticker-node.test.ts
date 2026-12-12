import { expect, test } from "bun:test";
import { loadStickerSource } from "./sticker-node";
import { stickersRegistry } from "@/lib/stickers/registry";
import type { StickerProvider } from "@/lib/stickers/types";

const testProvider: StickerProvider = {
	id: "worker-test",
	async search() {
		return { items: [], total: 0, hasMore: false };
	},
	async browse() {
		return { sections: [] };
	},
	resolveUrl() {
		return "data:image/png;base64,AA==";
	},
};
test("loads sticker sources without a Window Image constructor", async () => {
	const originalImage = Reflect.get(globalThis, "Image");
	const originalFetch = globalThis.fetch;
	const originalCreateImageBitmap = globalThis.createImageBitmap;
	Reflect.deleteProperty(globalThis, "Image");
	globalThis.fetch = Object.assign(
		async () => new Response(new Blob([new Uint8Array([1])])),
		{ preconnect: () => undefined },
	);
	globalThis.createImageBitmap = async () =>
		({ width: 200, height: 100 }) as ImageBitmap;
	stickersRegistry.register(testProvider.id, testProvider);
	try {
		const sticker = await loadStickerSource({
			stickerId: `worker-test:${crypto.randomUUID()}`,
		});
		expect(sticker.width).toBe(200);
		expect(sticker.height).toBe(100);
		expect(sticker.source).toBeDefined();
	} finally {
		globalThis.fetch = originalFetch;
		globalThis.createImageBitmap = originalCreateImageBitmap;
		if (originalImage !== undefined)
			Reflect.set(globalThis, "Image", originalImage);
	}
});
