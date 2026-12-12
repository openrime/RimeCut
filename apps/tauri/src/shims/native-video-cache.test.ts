import { beforeAll, expect, test } from "bun:test";
import {
	getNativeTrackIdentity,
	initializeNativeMediaPolicy,
} from "@rimecut/media-telemetry";
import {
	describeNativeMediaOpenFailure,
	hasBlockingNativeSeek,
	paintNativeThumbnail,
	nativeFramePolicy,
	shouldPublishNativeFrame,
} from "./native-video-cache";

beforeAll(async () => {
	await initializeNativeMediaPolicy();
});

test("paints native RGBA bytes into the exact-frame canvas", () => {
	const original = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
	class TestImageData {
		constructor(
			readonly data: Uint8ClampedArray,
			readonly width: number,
			readonly height: number,
		) {}
	}
	Object.defineProperty(globalThis, "ImageData", {
		configurable: true,
		value: TestImageData,
	});
	let written: TestImageData | undefined;
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => ({
			putImageData: (image: TestImageData) => {
				written = image;
			},
		}),
	} as unknown as HTMLCanvasElement;

	try {
		const bytes = new Uint8Array(24);
		const header = new DataView(bytes.buffer);
		header.setUint32(0, 2, true);
		header.setUint32(4, 1, true);
		header.setFloat64(8, 1.125, true);
		bytes.set([1, 2, 3, 4, 5, 6, 7, 8], 16);
		const result = paintNativeThumbnail(Array.from(bytes), canvas);
		expect(result).toEqual({ width: 2, height: 1, timestampSecs: 1.125 });
		expect([canvas.width, canvas.height]).toEqual([2, 1]);
		expect(Array.from(written?.data ?? [])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
	} finally {
		if (original) Object.defineProperty(globalThis, "ImageData", original);
		else Reflect.deleteProperty(globalThis, "ImageData");
	}
});

test("rejects obsolete, truncated, oversized, and nonfinite thumbnail payloads", () => {
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => {
			throw new Error("invalid thumbnail reached canvas allocation");
		},
	} as unknown as HTMLCanvasElement;
	const bytes = new Uint8Array(20);
	const header = new DataView(bytes.buffer);
	header.setUint32(0, 1, true);
	header.setUint32(4, 1, true);
	header.setFloat64(8, 1.125, true);
	for (const invalid of [
		[1, 0, 0, 0, 1, 0, 0, 0, 1, 2, 3, 4],
		Array.from(bytes.subarray(0, 15)),
		Array.from(bytes.subarray(0, 19)),
		[...bytes, 0],
	]) {
		expect(paintNativeThumbnail(invalid, canvas)).toBeNull();
	}
	for (const timestamp of [Number.NaN, Number.POSITIVE_INFINITY]) {
		header.setFloat64(8, timestamp, true);
		expect(paintNativeThumbnail(Array.from(bytes), canvas)).toBeNull();
	}
	header.setFloat64(8, 1.125, true);
	for (const dimension of [0, 401, 0xffffffff]) {
		header.setUint32(0, dimension, true);
		expect(paintNativeThumbnail(Array.from(bytes), canvas)).toBeNull();
	}
	expect([canvas.width, canvas.height]).toEqual([0, 0]);
});

test("uses Rust policy for quantized time, fractional FPS, and negative time", () => {
	const fractional = nativeFramePolicy({ time: 1, frameRate: 30000 / 1001 });
	expect(fractional?.durationSeconds).toBeCloseTo(1001 / 30000, 12);
	expect(fractional?.sampleIndex).toBe(29);
	expect(fractional?.quantizedTimeSeconds).toBe(Math.fround(1));
	const negative = nativeFramePolicy({ time: -1, frameRate: 30 });
	expect(negative?.quantizedTimeSeconds).toBe(0);
	expect(negative?.sampleIndex).toBe(0);
});

test("uses Rust strict half-frame cache validity boundary", () => {
	expect(
		nativeFramePolicy({
			time: 1,
			frameRate: 25,
			cachedFrameTimestampSeconds: 1.019,
		})?.valid,
	).toBe(true);
	expect(
		nativeFramePolicy({
			time: 1,
			frameRate: 25,
			cachedFrameTimestampSeconds: 1.02,
		})?.valid,
	).toBe(false);
});

test("keeps opaque native handle separate from explicit dual-track identity", () => {
	const identity = getNativeTrackIdentity({
		mediaId: "asset:rear",
		nativeMediaId: "opaque-native-id",
		trackCount: 2,
		trackIndex: 1,
	});
	expect(identity).toEqual({
		mediaId: "asset:rear",
		nativeMediaId: "opaque-native-id",
		decoderMediaId: "opaque-native-id:rear",
		trackIndex: 1,
	});
	expect(
		getNativeTrackIdentity({
			mediaId: "asset",
			nativeMediaId: "opaque-native-id",
			trackCount: 2,
			trackIndex: 2,
		}),
	).toBeUndefined();
});

test("holds native frame publication while playback is paused", () => {
	expect(shouldPublishNativeFrame(false, false)).toBe(false);
	expect(shouldPublishNativeFrame(true, false)).toBe(true);
	expect(shouldPublishNativeFrame(false, true)).toBe(true);
});

test("blocks native texture consumption until every pending decode has settled", () => {
	expect(hasBlockingNativeSeek(1)).toBe(true);
	expect(hasBlockingNativeSeek(2)).toBe(true);
	expect(hasBlockingNativeSeek(0)).toBe(false);
});

test("preserves native media-open failure details", () => {
	expect(
		describeNativeMediaOpenFailure(
			"app-container-path",
			new Error("decoder-open-failed: file not found"),
		),
	).toBe(
		"[NativeVideoCache] Cannot open app-container-path media source: decoder-open-failed: file not found",
	);
});
