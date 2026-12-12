import { describe, expect, test } from "bun:test";
import {
	DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
	DEFAULT_PUBLIC_PROVIDER_SET,
	isValidCapabilityId,
} from "../src";

describe("DEFAULT_PUBLIC_PROVIDER_SET — docs/rimecut-refactor.md §14.2.6", () => {
	test("every entry uses a grammar-valid capability id and reverse-DNS provider id", () => {
		expect(DEFAULT_PUBLIC_PROVIDER_SET.length).toBeGreaterThan(0);
		for (const entry of DEFAULT_PUBLIC_PROVIDER_SET) {
			expect(isValidCapabilityId(entry.capability)).toBe(true);
			expect(entry.providerId).toMatch(/^[a-z0-9]+(?:\.[a-z0-9-]+)+$/);
			expect(entry.priority).toBe("fallback");
			expect(entry.rationale.length).toBeGreaterThan(0);
		}
	});

	test("does not pin pure-software compute capabilities so higher-priority optional providers win by default", () => {
		for (const capability of [
			"compute.panorama.stitch/v1",
			"compute.gyro.fusion/v1",
			"compute.gyro.filter/v1",
			"compute.tracking.track/v1",
		]) {
			expect(DEFAULT_PUBLIC_PROVIDER_SELECTIONS[capability]).toBeUndefined();
		}
	});

	test("rejects mutations at runtime so callers cannot rewrite the reference set", () => {
		expect(() => {
			(DEFAULT_PUBLIC_PROVIDER_SELECTIONS as Record<string, string>)[
				"runtime.media.codec/v1"
			] = "org.example.evil";
		}).toThrow();
	});
});
