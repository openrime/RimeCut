import { describe, expect, test } from "bun:test";
import {
	CAPABILITY_SCOPES,
	isValidCapabilityId,
	parseCapabilityId,
	validateCapabilityId,
	type CapabilityScope,
} from "../capability";

describe("capability id grammar", () => {
	test("accepts three-plus-segment ids under every declared scope", () => {
		for (const scope of CAPABILITY_SCOPES) {
			const id = `${scope}.domain.name/v1`;
			expect(isValidCapabilityId(id)).toBe(true);
			const parsed = parseCapabilityId(id);
			expect(parsed).not.toBeNull();
			expect(parsed?.scope).toBe(scope as CapabilityScope);
			expect(parsed?.segments).toEqual([scope, "domain", "name"]);
			expect(parsed?.major).toBe(1);
		}
	});

	test("accepts optional subdomain segments and multi-digit majors", () => {
		const id = "compute.panorama.stitch.temporal/v42";
		const parsed = parseCapabilityId(id);
		expect(parsed?.segments).toEqual([
			"compute",
			"panorama",
			"stitch",
			"temporal",
		]);
		expect(parsed?.major).toBe(42);
	});

	test("rejects fewer than three segments before the version", () => {
		expect(isValidCapabilityId("gyro.filter/v1")).toBe(false);
		expect(isValidCapabilityId("runtime/v1")).toBe(false);
	});

	test("rejects unknown scope with the same grammar error", () => {
		expect(isValidCapabilityId("rimecut.video.inpainting/v1")).toBe(false);
		const errors: string[] = [];
		validateCapabilityId("rimecut.video.inpainting/v1", "cap", errors);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("cap");
		expect(errors[0]).toContain("feature|compute|media|render|runtime|host");
	});

	test("rejects uppercase, underscore, missing or malformed version", () => {
		expect(isValidCapabilityId("compute.Panorama.stitch/v1")).toBe(false);
		expect(isValidCapabilityId("compute.panorama_stitch.core/v1")).toBe(false);
		expect(isValidCapabilityId("compute.panorama.stitch")).toBe(false);
		expect(isValidCapabilityId("compute.panorama.stitch/v0")).toBe(false);
		expect(isValidCapabilityId("compute.panorama.stitch/vX")).toBe(false);
		expect(isValidCapabilityId("compute.panorama.stitch/1")).toBe(false);
	});

	test("rejects segments with leading, trailing, or double hyphens", () => {
		expect(isValidCapabilityId("compute.-panorama.stitch/v1")).toBe(false);
		expect(isValidCapabilityId("compute.panorama-.stitch/v1")).toBe(false);
		expect(isValidCapabilityId("compute.pan--orama.stitch/v1")).toBe(false);
	});

	test("validateCapabilityId prefixes the field name", () => {
		const errors: string[] = [];
		validateCapabilityId("weirdscope.a.b/v1", "provides[0].capability", errors);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("provides[0].capability");
	});

	test("validateCapabilityId rejects non-string values", () => {
		const errors: string[] = [];
		validateCapabilityId(42, "requiresCapabilities[0]", errors);
		expect(errors).toEqual([
			"requiresCapabilities[0] must be a string capability id",
		]);
	});
});
