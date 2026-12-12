import { describe, expect, it, vi } from "bun:test";
import { formatTimecodeSafe } from "@/lib/wasm";

describe("formatTimecodeSafe", () => {
	it("returns 00:00:00:00 for NaN instead of throwing from wasm", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(formatTimecodeSafe({ time: Number.NaN })).toBe("00:00:00:00");
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it("returns 00:00:00:00 for Infinity", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(formatTimecodeSafe({ time: Number.POSITIVE_INFINITY })).toBe(
			"00:00:00:00",
		);
		expect(formatTimecodeSafe({ time: Number.NEGATIVE_INFINITY })).toBe(
			"00:00:00:00",
		);
	});
	it("does not hit the non-finite fallback for finite input", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		// Under bun test preload, `rimecut-wasm` is stubbed (formatTimecode
		// returns undefined → the historical `?? ""` fallback). The invariant
		// under test: finite values return the formatter result, never the
		// "00:00:00:00" non-finite fallback.
		expect(
			formatTimecodeSafe({ time: 1_234_567, format: "HH:MM:SS:FF" }),
		).not.toBe("00:00:00:00");
	});
});
