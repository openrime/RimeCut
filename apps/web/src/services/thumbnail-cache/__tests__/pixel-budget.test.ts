import { expect, test } from "bun:test";
import {
	reserveThumbnailPixels,
	THUMBNAIL_COLD_PIXEL_BYTES,
} from "../pixel-budget";

test("admits one full-size DJI lens frame alongside bounded thumbnail surfaces", () => {
	const reserve = reserveThumbnailPixels();
	const releaseSurfaces = reserve(THUMBNAIL_COLD_PIXEL_BYTES);
	const lensFrameBytes = 3840 * 3840 * 4;
	const releaseFront = reserve(lensFrameBytes, "decoded-frame");

	expect(() => reserve(lensFrameBytes, "decoded-frame")).toThrow(
		"decoded frame budget exceeded",
	);
	expect(() => reserve(1)).toThrow("cold pixel budget exceeded");

	releaseFront();
	const releaseRear = reserve(lensFrameBytes, "decoded-frame");
	releaseFront();
	expect(() => reserve(lensFrameBytes, "decoded-frame")).toThrow(
		"decoded frame budget exceeded",
	);

	releaseRear();
	releaseSurfaces();
	reserve(4096 * 4096 * 4, "decoded-frame")();
	reserve(THUMBNAIL_COLD_PIXEL_BYTES)();
});

test("admits an opaque 8K decoded frame within a bounded single-frame budget", () => {
	const reserve = reserveThumbnailPixels();
	reserve(7680 * 3840 * 4, "decoded-frame")();

	const maxFrameBytes = 128 * 1024 * 1024;
	reserve(maxFrameBytes, "decoded-frame")();
	expect(() => reserve(maxFrameBytes + 1, "decoded-frame")).toThrow(
		"decoded frame budget exceeded",
	);
});
