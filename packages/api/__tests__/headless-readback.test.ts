/**
 * §14.3.5 readback contract — no-pixel-bytes wire invariant.
 *
 * The readback capability's whole reason for existing is to keep
 * pixel matrices off the IPC bus. This test enforces that invariant
 * structurally: a fully-populated `SharedFrameBuffer` descriptor
 * serialises to well under 1 KiB (typical: ~200 bytes) and never
 * carries any known pixel-bytes-shaped key.
 */
import { describe, expect, test } from "bun:test";
import type {
	SharedFrameBuffer,
	SharedMemoryTransport,
} from "@rimecut/api/headless";
import { READBACK_PIXEL_FORMATS } from "@rimecut/api/headless";

const PIXEL_KEYS = new Set([
	"pixels",
	"data",
	"buffer",
	"bytes",
	"bitmap",
	"payload",
	"raw",
	"array",
]);

function assertNoPixelKeys(value: unknown, path = "$"): void {
	if (value === null || value === undefined) return;
	if (Array.isArray(value)) {
		value.forEach((entry, i) => assertNoPixelKeys(entry, `${path}[${i}]`));
		return;
	}
	if (typeof value !== "object") return;
	const record = value as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (PIXEL_KEYS.has(key.toLowerCase())) {
			throw new Error(
				`readback wire shape contains a forbidden pixel key "${key}" at ${path}`,
			);
		}
		assertNoPixelKeys(record[key], `${path}.${key}`);
	}
}

const transports: readonly SharedMemoryTransport[] = [
	{ kind: "posix-shm", name: "/rimecut-frame-1", offset: 0 },
	{ kind: "windows-file-mapping", handleId: "hnd-1", offset: 0 },
	{ kind: "webgpu-buffer", bufferKey: "buf-1" },
	{ kind: "in-process-arraybuffer", bufferKey: "buf-2" },
];

describe("§14.3.5 readback wire contract", () => {
	test("SharedFrameBuffer descriptor serialises small and carries no pixel keys", () => {
		for (const transport of transports) {
			for (const format of READBACK_PIXEL_FORMATS) {
				const buffer = {
					bufferId: "buf-A",
					format,
					width: 1920,
					height: 1080,
					strideBytes: 7680,
					byteLength: 7680 * 1080,
					transport,
				} as unknown as Omit<SharedFrameBuffer, "release">;
				const encoded = JSON.stringify(buffer);
				expect(encoded.length).toBeLessThan(1024);
				assertNoPixelKeys(JSON.parse(encoded));
			}
		}
	});

	test("READBACK_PIXEL_FORMATS covers the seven formats providers must decode against", () => {
		expect([...READBACK_PIXEL_FORMATS]).toEqual([
			"rgba8unorm",
			"bgra8unorm",
			"rgba16float",
			"rgba32float",
			"nv12",
			"yuv420p",
			"y8",
		]);
	});
});
