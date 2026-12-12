import { describe, expect, test } from "bun:test";
import { resolveTrackingProviderId } from "../tracking-provider-index";

describe("worker tracking provider resolution", () => {
	test("resolves algorithms through the vendor-declared index", () => {
		// Public LK provider owns point tracking.
		expect(resolveTrackingProviderId("lk")).toBe("org.rimecut.tracking");
		// YOLOv8n vendor provider owns region algorithms.
		expect(resolveTrackingProviderId("yolov8n-track")).toBe(
			"org.rimecut.tracking-yolov8n",
		);
		expect(resolveTrackingProviderId("custom-track")).toBe(
			"org.rimecut.tracking-yolov8n",
		);
	});

	test("returns undefined for an algorithm no provider declares", () => {
		// A future vendor algorithm must fail loudly instead of silently
		// falling back to an unrelated provider.
		expect(resolveTrackingProviderId("vendor-x-track")).toBeUndefined();
	});
});
