import { describe, expect, test } from "bun:test";
import {
	formatCodecMode,
	getDefaultCodecPreference,
	getInitialCodecPreference,
} from "../preferences";

describe("default codec policy", () => {
	test.each([
		["web", "web"],
		["linux", "web"],
		["windows", "web"],
		["macos", "web"],
		["ios", "web"],
		["android", "web"],
	] as const)("uses an explicit unified candidate on %s", (platform, expected) => {
		expect(getDefaultCodecPreference(platform)).toBe(expected);
	});

	test("honors a single first-run backend override and ignores split or invalid values", () => {
		const previous = process.env.NEXT_PUBLIC_RIMECUT_CODEC;
		try {
			process.env.NEXT_PUBLIC_RIMECUT_CODEC = "native";
			expect(getInitialCodecPreference("web")).toBe("native");
			process.env.NEXT_PUBLIC_RIMECUT_CODEC = "com.acme.vaapi-codec";
			expect(getInitialCodecPreference("linux")).toBe("com.acme.vaapi-codec");
			process.env.NEXT_PUBLIC_RIMECUT_CODEC = "native/web";
			expect(getInitialCodecPreference("windows")).toBe("web");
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
