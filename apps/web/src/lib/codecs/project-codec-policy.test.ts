import { describe, expect, test } from "bun:test";
import { projectDecodePreferenceForMedia } from "./project-codec-policy";

describe("project codec pair for mixed media", () => {
	test("Apple keeps mixed HEVC and ProRes on native regardless of preference", () => {
		expect(
			projectDecodePreferenceForMedia({
				platform: "macos",
				media: [{ videoCodec: "hevc" }, { videoCodec: "prores" }],
				configured: "web",
			}),
		).toBe("native");
		expect(
			projectDecodePreferenceForMedia({
				platform: "ios",
				media: [{ videoCodec: "prores" }, { videoCodec: "hevc" }],
				configured: "web",
			}),
		).toBe("native");
	});

	test("non-Apple platforms keep mixed HEVC and ProRes on the public pair", () => {
		for (const platform of ["windows", "linux", "android", "web"] as const) {
			expect(
				projectDecodePreferenceForMedia({
					platform,
					media: [{ videoCodec: "hevc" }, { videoCodec: "prores" }],
					configured: "native",
				}),
			).toBe("web");
		}
	});

	test("projects without ProRes preserve their configured backend", () => {
		expect(
			projectDecodePreferenceForMedia({
				platform: "windows",
				media: [{ videoCodec: "hevc" }],
				configured: "native",
			}),
		).toBe("native");
	});
});
