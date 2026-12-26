import { describe, expect, test } from "bun:test";
import type { CodecRouterSnapshot } from "@rimecut/api";
import { createFormatter, formatScoped } from "@/lib/i18n/formatter";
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

	test("uses localized codec labels when translator is provided", () => {
		const formatter = createFormatter("zh-CN", {
			"zh-CN": {
				"editor.dialogs.capability.decode": "解码",
				"editor.dialogs.capability.encode": "编码",
				"editor.dialogs.capability.codec_mode.web": "Web 编解码器",
				"editor.dialogs.capability.codec_mode.native": "原生编解码器",
				"editor.dialogs.capability.codec_mode_split":
					"{decodeLabel}：{decode} · {encodeLabel}：{encode}",
			},
		});
		const t = (key: string, values?: Record<string, unknown>) =>
			formatScoped(formatter, "editor.dialogs", key, values);

		expect(codecModeLabel(snapshot("native", "native"), t)).toBe(
			"原生编解码器",
		);
		expect(codecModeLabel(snapshot("native", "web"), t)).toBe(
			"解码：原生编解码器 · 编码：Web 编解码器",
		);
	});
});
