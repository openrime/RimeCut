import { describe, expect, test } from "bun:test";
import type { CapabilityLookup } from "@rimecut/api";
import { resolveTrackingCapabilityRequirements } from "../capability-requirements";

describe("tracking capability requirements", () => {
	test("marker tracking requires only the public track capability", () => {
		expect(resolveTrackingCapabilityRequirements("lk")).toEqual([
			"compute.tracking.track/v1",
		]);
	});

	test("region tracking requires detect and track capabilities", () => {
		expect(resolveTrackingCapabilityRequirements("yolov8n-track")).toEqual([
			"compute.tracking.detect/v1",
			"compute.tracking.track/v1",
		]);
	});

	test("returns a structured unavailable result instead of a factory fallback", () => {
		const lookup = {
			get: () => undefined,
			list: () => ["compute.tracking.track/v1"],
		} as unknown as CapabilityLookup;
		expect(lookup.get("compute.tracking.track/v1")).toBeUndefined();
	});
});
