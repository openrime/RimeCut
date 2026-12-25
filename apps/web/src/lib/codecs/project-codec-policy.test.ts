import { describe, expect, test } from "bun:test";
import {
	projectDecodePreferenceForMedia,
	resolveProjectDecodeSelection,
} from "./project-codec-policy";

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

	test("resolveProjectDecodeSelection reports ProRes override reasons only when the requested backend is overridden", () => {
		for (const platform of ["windows", "linux", "android", "web"] as const) {
			expect(
				resolveProjectDecodeSelection({
					platform,
					media: [{ videoCodec: "hevc" }, { videoCodec: "prores" }],
					requested: "native",
				}),
			).toEqual({
				hasProres: true,
				preference: "web",
				overrideReason: "prores-requires-web",
			});
			expect(
				resolveProjectDecodeSelection({
					platform,
					media: [{ videoCodec: "prores" }],
					requested: "web",
				}),
			).toEqual({
				hasProres: true,
				preference: "web",
				overrideReason: null,
			});
		}

		for (const platform of ["macos", "ios"] as const) {
			expect(
				resolveProjectDecodeSelection({
					platform,
					media: [{ videoCodec: "prores" }],
					requested: "web",
				}),
			).toEqual({
				hasProres: true,
				preference: "native",
				overrideReason: "prores-requires-native",
			});
			expect(
				resolveProjectDecodeSelection({
					platform,
					media: [{ videoCodec: "prores" }],
					requested: "native",
				}),
			).toEqual({
				hasProres: true,
				preference: "native",
				overrideReason: null,
			});
		}

		expect(
			resolveProjectDecodeSelection({
				platform: "windows",
				media: [{ videoCodec: "hevc" }],
				requested: "native",
			}),
		).toEqual({
			hasProres: false,
			preference: "native",
			overrideReason: null,
		});
	});
});
