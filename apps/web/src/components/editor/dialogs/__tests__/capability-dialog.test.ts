import { describe, expect, test } from "bun:test";
import type { CodecRouterSnapshot } from "@rimecut/api";
import { codecModeLabel } from "../capability-dialog";

function snapshot(
	decode: "native" | "web",
	encode: "native" | "web",
): CodecRouterSnapshot {
	return {
		decode: {
			configured: decode,
			selected: decode,
			epoch: 1,
			terminalError: null,
			capabilities: null,
		},
		encode: {
			configured: encode,
			selected: encode,
			epoch: 2,
			terminalError: null,
			capabilities: null,
		},
		autoFallbackCount: 0,
	};
}

describe("native codec capability label", () => {
	test("shows one label when decode and encode match", () => {
		expect(codecModeLabel(snapshot("web", "web"))).toBe("Web Codec");
		expect(codecModeLabel(snapshot("native", "native"))).toBe("Native Codec");
	});

	test("shows both active modes when decode and encode differ", () => {
		expect(codecModeLabel(snapshot("native", "web"))).toBe(
			"Decode: Native Codec · Encode: Web Codec",
		);
	});
});
