import { describe, expect, test } from "bun:test";
import { resolveE2eExcludes, resolveE2eTimeout } from "./config-values";

describe("WebdriverIO spec exclusion", () => {
	test("excludes ad-hoc adaptive benchmarks by default", () => {
		expect(resolveE2eExcludes({})).toEqual([
			"./specs/adaptive-*.test.ts",
			"./specs/descriptor-*.test.ts",
			"./specs/tmp-*.test.ts",
		]);
	});

	test("allows explicitly selected ad-hoc specs", () => {
		expect(
			resolveE2eExcludes({
				RIMECUT_E2E_SPECS: "./specs/adaptive-real-media-ab.test.ts",
			}),
		).toEqual([]);
	});
});

describe("WebdriverIO timeout configuration", () => {
	test("keeps platform defaults", () => {
		expect(resolveE2eTimeout({})).toBe(120_000);
		expect(resolveE2eTimeout({ RIMECUT_E2E_PLATFORM: "android" })).toBe(
			300_000,
		);
	});

	test("uses the explicit timeout override", () => {
		expect(resolveE2eTimeout({ RIMECUT_E2E_TIMEOUT_MS: "45000" })).toBe(45_000);
	});

	test("falls back for empty, invalid, and non-positive overrides", () => {
		expect(resolveE2eTimeout({ RIMECUT_E2E_TIMEOUT_MS: "" })).toBe(120_000);
		expect(resolveE2eTimeout({ RIMECUT_E2E_TIMEOUT_MS: "abc" })).toBe(120_000);
		expect(
			resolveE2eTimeout({
				RIMECUT_E2E_PLATFORM: "android",
				RIMECUT_E2E_TIMEOUT_MS: "-1",
			}),
		).toBe(300_000);
	});
});
