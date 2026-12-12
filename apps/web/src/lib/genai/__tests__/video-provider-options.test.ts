import { describe, expect, it } from "bun:test";
import { getDefaultVideoResolution } from "../video/provider-registry";

describe("video provider options", () => {
	it("selects each provider's default resolution", () => {
		expect(getDefaultVideoResolution("seedance")).toBe("720p");
		expect(getDefaultVideoResolution("minimax-h3")).toBe("768P");
	});
});
