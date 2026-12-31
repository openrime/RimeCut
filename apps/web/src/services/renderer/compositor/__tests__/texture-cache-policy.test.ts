import { describe, expect, test } from "bun:test";
import {
	collectStaleTextureIds,
	IndependentNamespaceAllocator,
	isContentHashTextureCacheHit,
	isLut3dCacheHit,
	isSourceIdentityTextureCacheHit,
} from "../texture-cache-policy";

describe("texture-cache-policy", () => {
	test("allocates monotonic independent temporary prefixes and resets cleanly", () => {
		const allocator = new IndependentNamespaceAllocator();
		expect(allocator.nextTemporaryPrefix()).toBe("__independent:1:");
		expect(allocator.nextTemporaryPrefix()).toBe("__independent:2:");
		allocator.reset();
		expect(allocator.nextTemporaryPrefix()).toBe("__independent:1:");
	});

	test("collects stale texture IDs while honoring active and retained IDs", () => {
		const existing = [
			"video:1",
			"video:old",
			"__independent:1:front",
			"prefetch:1",
		];
		const next = new Set(["video:1"]);
		const stale = collectStaleTextureIds(
			existing,
			next,
			(id) => id.startsWith("__independent:1:") || id === "prefetch:1",
		);
		expect(stale).toEqual(["video:old"]);
	});

	test("matches LUT, content-hash, and source-identity cache hits strictly by hash/identity and dimensions", () => {
		expect(isLut3dCacheHit(undefined, "hash-a")).toBe(false);
		expect(isLut3dCacheHit("hash-a", "hash-a")).toBe(true);
		expect(isLut3dCacheHit("hash-a", "hash-b")).toBe(false);

		expect(
			isContentHashTextureCacheHit(
				{ contentHash: "h1", width: 1920, height: 1080 },
				{ contentHash: "h1", width: 1920, height: 1080 },
			),
		).toBe(true);
		expect(
			isContentHashTextureCacheHit(
				{ contentHash: "h1", width: 1920, height: 1080 },
				{ contentHash: "h1", width: 3840, height: 2160 },
			),
		).toBe(false);
		expect(
			isContentHashTextureCacheHit(
				{ contentHash: "h1", width: 1920, height: 1080 },
				{ contentHash: undefined, width: 1920, height: 1080 },
			),
		).toBe(false);

		const sampleA = { id: "frame-a" };
		const sampleB = { id: "frame-b" };
		expect(
			isSourceIdentityTextureCacheHit(
				{ source: sampleA, width: 640, height: 360 },
				{ source: sampleA, width: 640, height: 360 },
			),
		).toBe(true);
		expect(
			isSourceIdentityTextureCacheHit(
				{ source: sampleA, width: 640, height: 360 },
				{ source: sampleB, width: 640, height: 360 },
			),
		).toBe(false);
		expect(
			isSourceIdentityTextureCacheHit(
				{ source: sampleA, width: 640, height: 360, contentHash: "a" },
				{ source: sampleA, width: 640, height: 360, contentHash: "b" },
			),
		).toBe(false);
	});
});
