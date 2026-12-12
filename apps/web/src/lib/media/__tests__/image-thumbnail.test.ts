import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import type { Mock } from "bun:test";
import { generateImageThumbnailFromBlob } from "../image-thumbnail";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalDocument = Object.getOwnPropertyDescriptor(
	globalThis,
	"document",
);
let sourceError: Error | undefined;
let images: TestImage[];

class TestImage extends EventTarget {
	naturalWidth = 3840;
	naturalHeight = 2160;
	remove = mock(() => {});
	currentSrc = "";

	constructor() {
		super();
		images.push(this);
	}

	set src(value: string) {
		this.currentSrc = value;
		if (sourceError) throw sourceError;
	}
}

const drawImage = mock(() => {});
const toDataURL = mock(() => "data:image/jpeg;base64,thumbnail");
const getContext = mock((): { drawImage: typeof drawImage } | null => ({
	drawImage,
}));
const canvas = { width: 0, height: 0, getContext, toDataURL };
let createObjectURL: Mock<typeof URL.createObjectURL>;
let revokeObjectURL: Mock<typeof URL.revokeObjectURL>;
let removeEventListener: Mock<typeof EventTarget.prototype.removeEventListener>;

beforeEach(() => {
	images = [];
	sourceError = undefined;
	drawImage.mockReset();
	toDataURL.mockReset();
	toDataURL.mockReturnValue("data:image/jpeg;base64,thumbnail");
	getContext.mockReset();
	getContext.mockReturnValue({ drawImage });
	createObjectURL = spyOn(URL, "createObjectURL").mockReturnValue(
		"blob:image-thumbnail",
	);
	revokeObjectURL = spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
	removeEventListener = spyOn(TestImage.prototype, "removeEventListener");
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: { Image: TestImage },
	});
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => canvas },
	});
});

afterEach(() => {
	createObjectURL.mockRestore();
	revokeObjectURL.mockRestore();
	removeEventListener.mockRestore();
	if (originalWindow)
		Object.defineProperty(globalThis, "window", originalWindow);
	else Reflect.deleteProperty(globalThis, "window");
	if (originalDocument) {
		Object.defineProperty(globalThis, "document", originalDocument);
	} else Reflect.deleteProperty(globalThis, "document");
});

function expectReleased() {
	expect(revokeObjectURL).toHaveBeenCalledTimes(1);
	expect(revokeObjectURL).toHaveBeenCalledWith("blob:image-thumbnail");
	expect(images[0].remove).toHaveBeenCalledTimes(1);
	expect(removeEventListener).toHaveBeenCalledWith(
		"load",
		expect.any(Function),
	);
	expect(removeEventListener).toHaveBeenCalledWith(
		"error",
		expect.any(Function),
	);
}

describe("Blob image thumbnails", () => {
	for (const [width, height, thumbnailWidth, thumbnailHeight] of [
		[3840, 2160, 1280, 720],
		[1200, 2400, 360, 720],
		[320, 200, 320, 200],
	]) {
		test(`keeps ${width}x${height} source dimensions and renders the bounded JPEG`, async () => {
			const blob = new Blob(["image"], { type: "image/png" });
			const result = generateImageThumbnailFromBlob({ blob });
			const image = images[0];
			image.naturalWidth = width;
			image.naturalHeight = height;
			expect(createObjectURL).toHaveBeenCalledWith(blob);
			expect(image.currentSrc).toBe("blob:image-thumbnail");
			image.dispatchEvent(new Event("load"));
			image.dispatchEvent(new Event("load"));

			expect(await result).toEqual({
				thumbnailUrl: "data:image/jpeg;base64,thumbnail",
				width,
				height,
			});
			expect(canvas.width).toBe(thumbnailWidth);
			expect(canvas.height).toBe(thumbnailHeight);
			expect(drawImage).toHaveBeenCalledTimes(1);
			expect(drawImage).toHaveBeenCalledWith(
				image,
				0,
				0,
				thumbnailWidth,
				thumbnailHeight,
			);
			expect(toDataURL).toHaveBeenCalledWith("image/jpeg", 0.8);
			expectReleased();
			image.dispatchEvent(new Event("error"));
			expect(revokeObjectURL).toHaveBeenCalledTimes(1);
		});
	}

	test("rejects a decoding failure and ignores late load events", async () => {
		const result = generateImageThumbnailFromBlob({ blob: new Blob(["bad"]) });
		images[0].dispatchEvent(new Event("error"));
		await expect(result).rejects.toThrow("Could not load image");
		images[0].dispatchEvent(new Event("load"));
		expect(drawImage).not.toHaveBeenCalled();
		expectReleased();
	});

	for (const stage of ["context", "draw", "encode"] as const) {
		test(`releases the image URL when canvas ${stage} fails`, async () => {
			if (stage === "context") getContext.mockReturnValueOnce(null);
			if (stage === "draw") {
				drawImage.mockImplementationOnce(() => {
					throw new Error("draw failed");
				});
			}
			if (stage === "encode") {
				toDataURL.mockImplementationOnce(() => {
					throw new DOMException("Canvas is tainted", "SecurityError");
				});
			}
			const result = generateImageThumbnailFromBlob({ blob: new Blob() });
			images[0].dispatchEvent(new Event("load"));
			await expect(result).rejects.toThrow(
				stage === "context"
					? "Could not get canvas context"
					: stage === "draw"
						? "draw failed"
						: "Canvas is tainted",
			);
			expectReleased();
		});
	}

	test("releases resources when assigning the image source throws synchronously", async () => {
		sourceError = new Error("src failed");
		await expect(
			generateImageThumbnailFromBlob({ blob: new Blob() }),
		).rejects.toThrow("src failed");
		expectReleased();
	});

	test("does not revoke a URL it could not create", async () => {
		createObjectURL.mockImplementationOnce(() => {
			throw new Error("URL failed");
		});
		await expect(
			generateImageThumbnailFromBlob({ blob: new Blob() }),
		).rejects.toThrow("URL failed");
		expect(revokeObjectURL).not.toHaveBeenCalled();
		expect(images[0].remove).toHaveBeenCalledTimes(1);
	});
});
