import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FALLBACK_CHAIN, LOCALES } from "@/lib/i18n/config";
import { createFormatter, formatScoped } from "@/lib/i18n/formatter";
import { loadLocaleWithFallback } from "@/lib/i18n/loader";
import type { ExportWebFallbackReason } from "@/lib/export/availability";
import {
	ExportProgressView,
	formatExportWebFallbackNotice,
	shouldKeepExportDialogOpen,
} from "../export-button";

describe("export dialog dismissal policy", () => {
	test("keeps the dialog open while export is running", () => {
		expect(shouldKeepExportDialogOpen({ isExporting: true })).toBe(true);
	});

	test("allows dismissal after export is no longer running", () => {
		expect(shouldKeepExportDialogOpen({ isExporting: false })).toBe(false);
	});
});

describe("export dialog WebCodecs fallback notice", () => {
	test("formats localized fallback notices for every asymmetric encode fallback reason", async () => {
		const reasons: readonly ExportWebFallbackReason[] = [
			"encoder-unavailable",
			"audio-mux-unsupported",
			"codec-unsupported",
			"dimensions-exceeded",
		];

		for (const locale of LOCALES) {
			const bags = await loadLocaleWithFallback(
				locale,
				["editor"],
				FALLBACK_CHAIN[locale],
			);
			const formatter = createFormatter(locale, bags);
			const t = (key: string, values?: Record<string, unknown>) =>
				formatScoped(formatter, "editor", key, values);

			for (const reason of reasons) {
				const message = formatExportWebFallbackNotice({
					reason,
					format: "mp4-hevc",
					width: 7680,
					height: 3840,
					t,
				});
				expect(message.trim().length).toBeGreaterThan(0);
				expect(message).not.toContain("export.encoder.fallback_");
				if (reason === "codec-unsupported") {
					expect(message).toContain("HEVC");
				}
				if (reason === "dimensions-exceeded") {
					expect(message).toContain("HEVC");
					expect(message).toContain("7680");
					expect(message).toContain("3840");
				}
			}

			const finalizing = t("export.finalizing");
			expect(finalizing.trim().length).toBeGreaterThan(0);
			expect(finalizing).not.toContain("export.finalizing");

			const rtfLabel = t("export.rtf_label");
			const rtfTooltip = t("export.rtf_tooltip");
			expect(rtfLabel.trim().length).toBeGreaterThan(0);
			expect(rtfLabel).not.toContain("export.rtf_label");
			expect(rtfTooltip.trim().length).toBeGreaterThan(0);
			expect(rtfTooltip).not.toContain("export.rtf_tooltip");
		}
	});
});

describe("export dialog bottom-left RTF readout", () => {
	test("renders RTF readout on the left of the cancel button in pending, active, and finalizing states", async () => {
		const bags = await loadLocaleWithFallback(
			"zh-CN",
			["editor"],
			FALLBACK_CHAIN["zh-CN"],
		);
		const formatter = createFormatter("zh-CN", bags);
		const t = (key: string, values?: Record<string, unknown>) =>
			formatScoped(formatter, "editor", key, values);

		const pendingHtml = renderToStaticMarkup(
			createElement(ExportProgressView, {
				progress: 0,
				rtf: null,
				onCancel: () => {},
				t,
			}),
		);
		expect(pendingHtml).toContain('data-testid="export-rtf"');
		expect(pendingHtml).toContain("RTF");
		expect(pendingHtml).toContain("—");
		expect(pendingHtml.indexOf('data-testid="export-rtf"')).toBeLessThan(
			pendingHtml.indexOf('data-testid="export-cancel-button"'),
		);

		const activeHtml = renderToStaticMarkup(
			createElement(ExportProgressView, {
				progress: 0.42,
				rtf: 0.654,
				onCancel: () => {},
				t,
			}),
		);
		expect(activeHtml).toContain("0.65");
		expect(activeHtml).toContain(t("export.rtf_tooltip"));

		const finalizingHtml = renderToStaticMarkup(
			createElement(ExportProgressView, {
				progress: 1,
				rtf: 1.42,
				onCancel: () => {},
				t,
			}),
		);
		expect(finalizingHtml).toContain(t("export.finalizing"));
		expect(finalizingHtml).toContain("1.42");
	});
});
