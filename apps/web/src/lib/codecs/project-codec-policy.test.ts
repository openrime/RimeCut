import { describe, expect, test } from "bun:test";
import {
	projectCodecPreferenceForMedia,
	resolveProjectCodecSelection,
} from "./project-codec-policy";

describe("project codec pair for mixed media", () => {
	test("Apple keeps mixed HEVC and ProRes on native regardless of preference", () => {
		expect(
			projectCodecPreferenceForMedia({
				platform: "macos",
				media: [{ videoCodec: "hevc" }, { videoCodec: "prores" }],
				configured: "web",
			}),
		).toBe("native");
		expect(
			projectCodecPreferenceForMedia({
				platform: "ios",
				media: [{ videoCodec: "prores" }, { videoCodec: "hevc" }],
				configured: "web",
			}),
		).toBe("native");
	});

	test("non-Apple platforms keep mixed HEVC and ProRes on the public pair", () => {
		for (const platform of ["windows", "linux", "android", "web"] as const) {
			expect(
				projectCodecPreferenceForMedia({
					platform,
					media: [{ videoCodec: "hevc" }, { videoCodec: "prores" }],
					configured: "native",
				}),
			).toBe("web");
		}
	});

	test("projects without ProRes preserve their configured backend", () => {
		expect(
			projectCodecPreferenceForMedia({
				platform: "windows",
				media: [{ videoCodec: "hevc" }],
				configured: "native",
			}),
		).toBe("native");
	});

	test("resolveProjectCodecSelection reports ProRes override reasons only when the requested backend is overridden", () => {
		for (const platform of ["windows", "linux", "android", "web"] as const) {
			expect(
				resolveProjectCodecSelection({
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
				resolveProjectCodecSelection({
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
				resolveProjectCodecSelection({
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
				resolveProjectCodecSelection({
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
			resolveProjectCodecSelection({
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
