import { describe, expect, test } from "bun:test";
import { loadGaugeNumericFont, GAUGE_FONT_FAMILY } from "../gauge-font";

describe("gauge font", () => {
	test("registers and reports the embedded monospace family", async () => {
		await loadGaugeNumericFont();
		// Registration succeeds (or is already loaded): the family name is
		// the stable contract consumed by the sprite renderer.
		expect(GAUGE_FONT_FAMILY).toBe("Geist Mono");
	});

	test("load is idempotent across repeated calls", async () => {
		await loadGaugeNumericFont();
		await loadGaugeNumericFont();
		// No throw on repeat registration is the contract.
		expect(true).toBe(true);
	});
});
