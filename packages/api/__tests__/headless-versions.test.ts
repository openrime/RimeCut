import { describe, expect, test } from "bun:test";
import {
	ENGINE_ERROR_CODES,
	HEADLESS_API_VERSION,
	PROJECT_SCHEMA_VERSION,
	isEngineErrorCode,
} from "../src/headless";

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

describe("§14.3.1 headless — versioning anchors", () => {
	test("HEADLESS_API_VERSION follows semver so consumers can compare it against apiVersion ranges", () => {
		expect(HEADLESS_API_VERSION).toMatch(SEMVER);
	});

	test("PROJECT_SCHEMA_VERSION is a monotonic positive integer bumped only on on-disk breakage", () => {
		expect(Number.isInteger(PROJECT_SCHEMA_VERSION)).toBe(true);
		expect(PROJECT_SCHEMA_VERSION).toBeGreaterThan(0);
	});
});

describe("§14.3.1 headless — engine error taxonomy", () => {
	test("every ENGINE_ERROR_CODES entry is unique and lowercase-hyphen", () => {
		const seen = new Set(ENGINE_ERROR_CODES);
		expect(seen.size).toBe(ENGINE_ERROR_CODES.length);
		for (const code of ENGINE_ERROR_CODES) {
			expect(code).toMatch(/^[a-z]+(?:-[a-z]+)*$/);
		}
	});

	test("isEngineErrorCode narrows arbitrary values to the closed union", () => {
		expect(isEngineErrorCode("session-invalid")).toBe(true);
		expect(isEngineErrorCode("provider-not-found")).toBe(true);
		expect(isEngineErrorCode("not-a-code")).toBe(false);
		expect(isEngineErrorCode(42)).toBe(false);
		expect(isEngineErrorCode(undefined)).toBe(false);
	});
});
