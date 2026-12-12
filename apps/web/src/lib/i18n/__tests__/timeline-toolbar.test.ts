import { describe, expect, it } from "bun:test";
import { FALLBACK_CHAIN, LOCALES } from "../config";
import { createFormatter } from "../formatter";
import { loadBundle, loadLocaleWithFallback } from "../loader";

const TIMELINE_TOOLTIP_KEYS = [
	"split_element",
	"split_left",
	"split_right",
	"extract_audio",
	"recover_audio",
	"duplicate_element",
	"delete_element",
	"add_bookmark",
	"remove_bookmark",
	"open_graph_editor",
	"auto_snapping",
	"ripple_editing",
	"open_scenes",
	"mute_track",
	"unmute_track",
	"hide_track",
	"show_track",
	"select_keyframe",
	"open_effects",
	"open_lut",
	"reset_bookmark_color",
	"zoom_out",
	"zoom_in",
	"shortcut_or",
] as const;

const FREEZE_FRAME_KEYS = [
	"freeze_frame",
	"freeze_frame_select_video",
	"freeze_frame_outside",
	"freeze_frame_busy",
	"freeze_frame_failed",
] as const;

const GRAPH_EDITOR_UNAVAILABLE_KEYS = [
	"no-keyframe-selected",
	"multiple-keyframes-selected",
	"selected-keyframes-span-multiple-elements",
	"selected-keyframes-are-not-adjacent",
	"selected-properties-have-no-shared-component",
	"selected-element-missing",
	"selected-element-has-no-animations",
	"selected-keyframe-has-no-scalar-channel",
	"selected-keyframe-missing-on-channel",
	"selected-keyframe-has-no-next-segment",
	"selected-segment-is-hold",
	"selected-segment-is-flat",
] as const;

describe("timeline toolbar translations", () => {
	it("provides every icon tooltip in every supported locale", async () => {
		for (const locale of LOCALES) {
			const bundle = await loadBundle(locale, "editor.panels");
			for (const key of TIMELINE_TOOLTIP_KEYS) {
				expect(bundle[`editor.panels.timeline.${key}`]).toBeString();
			}
			for (const key of GRAPH_EDITOR_UNAVAILABLE_KEYS) {
				expect(
					bundle[`editor.panels.timeline.graph_unavailable.${key}`],
				).toBeString();
			}
		}
	});

	it("resolves freeze-frame copy through the supported locale fallback chains", async () => {
		for (const locale of LOCALES) {
			const bags = await loadLocaleWithFallback(
				locale,
				["editor.panels"],
				FALLBACK_CHAIN[locale],
			);
			const formatter = createFormatter(locale, bags);
			for (const key of FREEZE_FRAME_KEYS) {
				const fullKey = `editor.panels.timeline.${key}`;
				const translated = formatter.format(fullKey);
				expect(translated).not.toBe(fullKey);
				expect(translated.length).toBeGreaterThan(0);
			}
		}
	});

	it("resolves Simplified Chinese hover copy instead of English fallback", async () => {
		const bundle = await loadBundle("zh-CN", "editor.panels");

		expect(bundle["editor.panels.timeline.split_element"]).toBe("分割片段");
		expect(bundle["editor.panels.timeline.zoom_in"]).toBe("放大时间线");
		expect(bundle["editor.panels.timeline.freeze_frame"]).toBe("定格帧");
		expect(
			bundle["editor.panels.timeline.graph_unavailable.no-keyframe-selected"],
		).toBe("选择一个关键帧以编辑曲线");
	});
});
