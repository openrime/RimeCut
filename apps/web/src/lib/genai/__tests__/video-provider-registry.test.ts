import { describe, expect, it } from "bun:test";
import { getVideoProvider } from "../video/provider-registry";
import { minimaxH3Adapter } from "../video/minimax-h3-adapter";
import { seedanceAdapter } from "../video/seedance-adapter";

describe("video provider registry", () => {
	it("returns the two built-in adapters", () => {
		expect(getVideoProvider("seedance")).toBe(seedanceAdapter);
		expect(getVideoProvider("minimax-h3")).toBe(minimaxH3Adapter);
	});

	it("rejects an unknown provider defensively at runtime", () => {
		expect(() => getVideoProvider("unknown" as "seedance")).toThrow(
			'Unknown video provider "unknown".',
		);
	});
});
