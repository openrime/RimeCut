import { describe, expect, test } from "bun:test";
import {
	normalizeProviderDocument,
	normalizeProviderId,
	normalizeProviderSelections,
} from "../provider-identity";
import fixture from "../../__tests__/fixtures/provider-identity-migration.json";

describe("provider identity migration", () => {
	for (const { input, expected } of fixture.identities) {
		test(`normalizes ${input} without changing unrelated identities`, () => {
			expect(normalizeProviderId(input)).toBe(expected);
			expect(normalizeProviderId(normalizeProviderId(input))).toBe(expected);
		});
	}

	test("preserves document configuration, unknown fields and revision without mutating input", () => {
		const input = fixture.document.input;
		const original = structuredClone(input);
		const migrated = normalizeProviderDocument(input);
		expect(migrated).toEqual(fixture.document.expected);
		expect(input).toEqual(original);
		expect(migrated.revision).toBe(input.revision);
		expect(migrated.providers["compute.tracking.track/v1"].config).toBe(
			input.providers["compute.tracking.track/v1"].config,
		);
		expect(normalizeProviderDocument(migrated)).toBe(migrated);
	});

	test("does not reinterpret arbitrary opaque strings or inherited object names", () => {
		expect(normalizeProviderId("toString")).toBe("toString");
		expect(normalizeProviderId("__proto__")).toBe("__proto__");
		const providers = {
			"runtime.example/v1": {
				providerId: "com.example.provider",
				config: { nested: "com.rimecut.tracking-yolov8n" },
			},
		};
		expect(normalizeProviderSelections(providers)).toBe(providers);
	});
});
