import { describe, expect, it, mock } from "bun:test";
import {
	decodeTrackingRgbaBinaryV1,
	encodeTrackingRgbaBinaryV1,
	isNativeTrackerAvailable,
	NativeYOLOTrackingMethod,
	TRACKING_RGBA_BINARY_HEADER_BYTES,
	TRACKING_RGBA_MAX_DIMENSION,
} from "./native-yolo-tracking-method";

const invokeNative = mock(async () => ({
	kind: "ready" as const,
	resolvedBackend: { backendKind: "fixture" },
}));
const invokeNativeBinary = mock(async () => new Uint8Array());
const commands = { invoke: invokeNative, invokeBinary: invokeNativeBinary };

describe("tracking RFT1 IPC", () => {
	it("encodes the little-endian header and preserves RGBA byte order", () => {
		const rgba = new Uint8Array([
			0x11, 0x22, 0x33, 0x44, 0xaa, 0xbb, 0xcc, 0xdd,
		]);
		const payload = encodeTrackingRgbaBinaryV1(
			{ bytes: rgba, width: 2, height: 1 },
			12.5,
		);
		const header = new DataView(
			payload.buffer,
			payload.byteOffset,
			TRACKING_RGBA_BINARY_HEADER_BYTES,
		);

		expect(Array.from(payload.subarray(0, 4))).toEqual([
			0x52, 0x46, 0x54, 0x31,
		]);
		expect(Array.from(payload.subarray(4, 8))).toEqual([2, 0, 0, 0]);
		expect(header.getUint32(4, true)).toBe(2);
		expect(header.getUint32(8, true)).toBe(1);
		expect(header.getFloat64(12, true)).toBe(12.5);
		expect(
			Array.from(payload.subarray(TRACKING_RGBA_BINARY_HEADER_BYTES)),
		).toEqual(Array.from(rgba));
	});

	it("rejects invalid dimensions, lengths, limits, and timestamps", () => {
		expect(() =>
			encodeTrackingRgbaBinaryV1(
				{ bytes: new Uint8Array(), width: 0, height: 1 },
				0,
			),
		).toThrow("positive integers");
		expect(() =>
			encodeTrackingRgbaBinaryV1(
				{
					bytes: new Uint8Array(),
					width: TRACKING_RGBA_MAX_DIMENSION + 1,
					height: 1,
				},
				0,
			),
		).toThrow("exceed maximum");
		expect(() =>
			encodeTrackingRgbaBinaryV1(
				{ bytes: new Uint8Array(), width: 4096, height: 2049 },
				0,
			),
		).toThrow("payload exceeds maximum");
		expect(() =>
			encodeTrackingRgbaBinaryV1(
				{ bytes: new Uint8Array(3), width: 1, height: 1 },
				0,
			),
		).toThrow("length 3 != expected 4");
		expect(() =>
			encodeTrackingRgbaBinaryV1(
				{ bytes: new Uint8Array(4), width: 1, height: 1 },
				Number.POSITIVE_INFINITY,
			),
		).toThrow("timestamp must be finite");
	});

	it("decodes UTF-8 JSON detection results and rejects non-array output", () => {
		const encoded = new TextEncoder().encode(
			JSON.stringify([
				{
					track_id: 7,
					class_id: 0,
					score: 0.75,
					bbox: [0.1, 0.2, 0.3, 0.4],
				},
			]),
		);
		expect(decodeTrackingRgbaBinaryV1(encoded)[0]?.track_id).toBe(7);
		expect(() =>
			decodeTrackingRgbaBinaryV1(new TextEncoder().encode("{}")),
		).toThrow("must be a JSON array");
	});

	it("caches native initialization and invokes tracker_initialize_v2 once", async () => {
		Object.defineProperty(globalThis, "__TAURI_INTERNALS__", {
			configurable: true,
			value: {},
		});
		invokeNative.mockClear();
		expect(await isNativeTrackerAvailable(commands)).toBe(true);
		expect(await isNativeTrackerAvailable(commands)).toBe(true);
		expect(invokeNative).toHaveBeenCalledTimes(1);
		expect(invokeNative).toHaveBeenCalledWith(
			"tracking",
			"tracker_initialize_v2",
		);
		delete (globalThis as { __TAURI_INTERNALS__?: unknown })
			.__TAURI_INTERNALS__;
	});

	it("caches JSON fallback only after an explicit unsupported-binary error", async () => {
		class FakeOffscreenCanvas {
			width: number;
			height: number;

			constructor(width: number, height: number) {
				this.width = width;
				this.height = height;
			}

			getContext() {
				return {
					drawImage() {},
					getImageData: () => ({
						data: new Uint8ClampedArray([1, 2, 3, 4]),
					}),
				};
			}
		}
		Object.defineProperty(globalThis, "OffscreenCanvas", {
			configurable: true,
			value: FakeOffscreenCanvas,
		});
		invokeNative.mockClear();
		invokeNative.mockResolvedValue([] as never);
		invokeNativeBinary.mockClear();
		invokeNativeBinary.mockRejectedValueOnce(
			new Error("unknown tracking command: tracker_detect_rgba_binary_v1"),
		);
		let frame = 1;
		const method = new NativeYOLOTrackingMethod(commands);
		await method.init({
			canvasWidth: 1,
			canvasHeight: 1,
			getFrame: () => ({ frame: frame++, time: 0 }),
			getSourceFrame: () => ({ width: 1, height: 1 }) as CanvasImageSource,
		});
		await method.tick();
		await method.tick();
		expect(invokeNativeBinary).toHaveBeenCalledTimes(1);
		expect(invokeNative).toHaveBeenCalledTimes(2);
		method.dispose();
		delete (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
	});
});
