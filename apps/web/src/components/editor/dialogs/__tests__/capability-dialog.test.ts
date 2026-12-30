import { describe, expect, test } from "bun:test";
import type { CodecRouterSnapshot } from "@rimecut/api";
import { createFormatter, formatScoped } from "@/lib/i18n/formatter";
import { codecModeLabel } from "../capability-dialog";

function snapshot(
	mode: "native" | "web" | string,
	selected: "native" | "web" | string | null = mode,
): CodecRouterSnapshot {
	return {
		configured: mode,
		selected,
		epoch: 1,
		terminalError: null,
		capabilities: null,
		autoFallbackCount: 0,
	};
}

describe("native codec capability label", () => {
	test("shows the active or configured unified codec mode label", () => {
		expect(codecModeLabel(snapshot("web"))).toBe("Web Codec");
		expect(codecModeLabel(snapshot("native"))).toBe("Native Codec");
		expect(codecModeLabel(snapshot("native", null))).toBe("Native Codec");
		expect(codecModeLabel(snapshot("com.acme.vaapi-codec"))).toBe(
			"com.acme.vaapi-codec",
		);
	});

	test("uses localized codec labels when translator is provided", () => {
		const formatter = createFormatter("zh-CN", {
			"zh-CN": {
				"editor.dialogs.capability.codec_mode.web": "Web 编解码器",
				"editor.dialogs.capability.codec_mode.native": "原生编解码器",
			},
		});
		const t = (key: string, values?: Record<string, unknown>) =>
			formatScoped(formatter, "editor.dialogs", key, values);

		expect(codecModeLabel(snapshot("native"), t)).toBe("原生编解码器");
		expect(codecModeLabel(snapshot("web"), t)).toBe("Web 编解码器");
	});
});
