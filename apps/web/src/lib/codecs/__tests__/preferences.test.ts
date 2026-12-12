import { describe, expect, test } from "bun:test";
import {
	formatCodecMode,
	getDefaultCodecPreferences,
	getInitialCodecPreferences,
} from "../preferences";

describe("default codec policy", () => {
	test.each([
		["web", { decode: "web", encode: "web" }],
		["linux", { decode: "web", encode: "web" }],
		["windows", { decode: "web", encode: "web" }],
		["macos", { decode: "web", encode: "web" }],
		["ios", { decode: "web", encode: "web" }],
		["android", { decode: "web", encode: "web" }],
	] as const)("uses an explicit candidate on %s", (platform, expected) => {
		expect(getDefaultCodecPreferences(platform)).toEqual(expected);
	});

	test("uses one first-run override for both operations", () => {
		const previous = process.env.NEXT_PUBLIC_RIMECUT_CODEC;
		try {
			process.env.NEXT_PUBLIC_RIMECUT_CODEC = "native";
			expect(getInitialCodecPreferences("web")).toEqual({
				decode: "native",
				encode: "native",
			});
			process.env.NEXT_PUBLIC_RIMECUT_CODEC = "native/web";
			expect(getInitialCodecPreferences("windows")).toEqual({
				decode: "native",
				encode: "web",
			});
		} finally {
			if (previous === undefined) delete process.env.NEXT_PUBLIC_RIMECUT_CODEC;
			else process.env.NEXT_PUBLIC_RIMECUT_CODEC = previous;
		}
	});

	test.each([
		["web", "Web Codec"],
		["native", "Native Codec"],
		["auto", "Auto"],
	] as const)("formats %s mode as %s", (mode, label) => {
		expect(formatCodecMode(mode)).toBe(label);
	});
});
