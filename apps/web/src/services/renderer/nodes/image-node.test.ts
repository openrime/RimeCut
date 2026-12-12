import { expect, spyOn, test } from "bun:test";
import { loadImageSource } from "./image-node";

test("main-thread image pixels come from a temporary Blob URL and remain exportable", async () => {
	const originalImage = Object.getOwnPropertyDescriptor(globalThis, "Image");
	const ownedUrls = new Set<string>();
	class OriginCheckedImage {
		onload: (() => void) | null = null;
		onerror: (() => void) | null = null;
		naturalWidth = 80;
		naturalHeight = 40;
		set src(value: string) {
			if (!ownedUrls.has(value))
				throw new DOMException("Tainted image source", "SecurityError");
			queueMicrotask(() => this.onload?.());
		}
	}
	Object.defineProperty(globalThis, "Image", {
		configurable: true,
		value: OriginCheckedImage,
	});
	const fetchImage = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async () => new Response(new Blob(["pixels"], { type: "image/png" })),
			{ preconnect: globalThis.fetch.preconnect },
		),
	);
	const createUrl = spyOn(URL, "createObjectURL").mockImplementation(() => {
		ownedUrls.add("blob:render-image");
		return "blob:render-image";
	});
	const revokeUrl = spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
		ownedUrls.delete(url);
	});
	try {
		const result = await loadImageSource(
			"http://asset.localhost/renderer-origin-check.png",
		);
		expect(result.width).toBe(80);
		expect(result.height).toBe(40);
		expect(fetchImage).toHaveBeenCalledWith(
			"http://asset.localhost/renderer-origin-check.png",
		);
		expect(result.source).toBeInstanceOf(OriginCheckedImage);
		expect(revokeUrl).toHaveBeenCalledWith("blob:render-image");
		expect(ownedUrls.size).toBe(0);
	} finally {
		fetchImage.mockRestore();
		createUrl.mockRestore();
		revokeUrl.mockRestore();
		if (originalImage)
			Object.defineProperty(globalThis, "Image", originalImage);
		else Reflect.deleteProperty(globalThis, "Image");
	}
});
