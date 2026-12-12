import { describe, expect, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PluginHostContext } from "@rimecut/api";
import type {
	OnlineCalibrationUiState,
	PluginHost,
	PluginUI,
} from "@rimecut/api";
import en from "../i18n/en.json";
import zhCN from "../i18n/zh-CN.json";
import type { OnlineCalibrationAvailability } from "../online-calibration";
import { PanoramaOnlineCalibrationSection } from "../online-calibration-panel";

function translator(messages: Record<string, string>) {
	return (key: string, values?: Record<string, unknown>): string => {
		const prefix = "plugin.panorama.";
		const template = key.startsWith(prefix)
			? messages[key.slice(prefix.length)]
			: undefined;
		if (template === undefined) return key;
		return template.replace(/\{(\w+)\}/g, (match, name: string) =>
			values && name in values ? String(values[name]) : match,
		);
	};
}

function passthrough(tag: string) {
	return ({ children }: { children: ReactNode }) =>
		createElement(tag, null, children);
}

const ui = {
	Section: passthrough("section"),
	SectionHeader: passthrough("div"),
	SectionTitle: passthrough("h3"),
	SectionContent: passthrough("div"),
	SectionFields: passthrough("div"),
	SectionField: passthrough("div"),
} as unknown as PluginUI;

interface CalibrationCalls {
	start: string[];
	reset: string[];
	cancel: number;
}

function createService(
	state: OnlineCalibrationUiState,
	availability: OnlineCalibrationAvailability,
) {
	const calls: CalibrationCalls = { start: [], reset: [], cancel: 0 };
	return {
		calls,
		service: {
			subscribe: () => () => {},
			getState: () => state,
			getAvailability: () => availability,
			start: async (elementId: string) => {
				calls.start.push(elementId);
			},
			reset: async (mediaId: string) => {
				calls.reset.push(mediaId);
			},
			cancel: () => {
				calls.cancel += 1;
			},
		},
	};
}

function renderPanel({
	state,
	availability,
	mediaId = "media",
	elementId = "element",
	locale = "en",
	hasBridge = true,
	hasProvider = true,
	hasOnlineCalibration = false,
}: {
	state: OnlineCalibrationUiState;
	availability: OnlineCalibrationAvailability;
	mediaId?: string;
	elementId?: string;
	locale?: "en" | "zh-CN";
	hasBridge?: boolean;
	hasProvider?: boolean;
	hasOnlineCalibration?: boolean;
}) {
	const messages = (locale === "zh-CN" ? zhCN : en) as Record<string, string>;
	const { service, calls } = createService(state, availability);
	const host = {
		editor: { onlineCalibration: hasBridge ? service : undefined },
		ui,
		capabilities: {
			get: () => (hasProvider ? {} : undefined),
		},
		t: translator(messages),
		locale,
	} as unknown as PluginHost;
	const html = renderToStaticMarkup(
		createElement(
			PluginHostContext.Provider,
			{ value: host },
			createElement(PanoramaOnlineCalibrationSection, {
				elementId,
				mediaId,
				hasOnlineCalibration,
			}),
		),
	);
	return { html, calls };
}

function buttonTag(html: string, testId: string): string {
	const escaped = testId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return (
		html.match(new RegExp(`<button[^>]*data-testid="${escaped}"[^>]*>`))?.[0] ??
		""
	);
}

function isDisabled(html: string, testId: string): boolean {
	return buttonTag(html, testId).includes(' disabled=""');
}

describe("panorama online calibration panel", () => {
	test("stays absent when the host does not expose the service", () => {
		const { html } = renderPanel({
			state: { status: "idle", progress: 0 },
			availability: { enabled: true },
			hasBridge: false,
		});
		expect(html).toBe("");
	});

	test("stays absent when the online calibration provider is not registered", () => {
		const { html } = renderPanel({
			state: { status: "idle", progress: 0 },
			availability: { enabled: false, reason: "provider-unavailable" },
			hasProvider: false,
			hasOnlineCalibration: true,
		});
		expect(html).toBe("");
	});

	test("renders ready state, start action and the no-result reset hint", () => {
		const { html } = renderPanel({
			state: { status: "idle", progress: 0 },
			availability: { enabled: true },
		});
		expect(html).toContain("Online calibration");
		expect(html).toContain("Ready");
		expect(html).toContain("Calibrate");
		expect(html).toContain('data-status="idle"');
		expect(isDisabled(html, "panorama-online-calibration-start")).toBe(false);
		expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(true);
		expect(buttonTag(html, "panorama-online-calibration-reset")).toContain(
			"No online calibration result to reset.",
		);
	});

	test("shows running progress and an operation-lock-exempt cancel action", () => {
		const { html } = renderPanel({
			state: { status: "running", progress: 0.42, mediaId: "media" },
			availability: { enabled: false, reason: "busy" },
			hasOnlineCalibration: true,
		});
		expect(html).toContain("Calibrating…");
		expect(html).toContain("42%");
		expect(html).toContain('data-status="running"');
		expect(html).toContain("<progress");
		expect(isDisabled(html, "panorama-online-calibration-start")).toBe(true);
		const cancel = buttonTag(html, "panorama-online-calibration-cancel");
		expect(cancel).toContain("data-editor-operation-lock-allow");
		expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(true);
		expect(html).not.toContain(
			"Another operation is using the editor. Wait for it to finish.",
		);
	});

	test("localizes the unavailable prerequisite instead of only disabling start", () => {
		const { html } = renderPanel({
			state: { status: "idle", progress: 0 },
			availability: {
				enabled: false,
				reason: "missing-source-calibration",
			},
		});
		expect(html).toContain("This clip has no dual-lens calibration to refine.");
		expect(isDisabled(html, "panorama-online-calibration-start")).toBe(true);
	});

	test("disables unsupported formats with a concise localized hint and keeps reset available", () => {
		for (const locale of ["en", "zh-CN"] as const) {
			const { html } = renderPanel({
				state: { status: "idle", progress: 0 },
				availability: { enabled: false, reason: "unsupported-source-format" },
				hasOnlineCalibration: true,
				locale,
			});
			expect(isDisabled(html, "panorama-online-calibration-start")).toBe(true);
			expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(false);
			expect(html).toContain(
				locale === "en"
					? "Online calibration does not support this source format."
					: "当前在线校准不支持此素材格式。",
			);
		}
	});

	test("requires paused playback and explains the prerequisite in both locales", () => {
		for (const locale of ["en", "zh-CN"] as const) {
			const { html } = renderPanel({
				state: { status: "idle", progress: 0 },
				availability: { enabled: false, reason: "playing" },
				locale,
			});
			expect(isDisabled(html, "panorama-online-calibration-start")).toBe(true);
			expect(html).toContain(
				locale === "en"
					? "Pause playback before calibrating."
					: "请先暂停播放，再开始校准。",
			);
		}
	});

	test("shows a concise failure and keeps reset available without exposing technical details", () => {
		const { html } = renderPanel({
			state: {
				status: "failed",
				progress: 1,
				mediaId: "media",
				error: "solver exploded",
			},
			availability: {
				enabled: false,
				reason: "missing-source-calibration",
			},
			hasOnlineCalibration: true,
		});
		expect(html).toContain("Calibration failed.");
		expect(html).not.toContain("solver exploded");
		expect(html).toContain("This clip has no dual-lens calibration to refine.");
		expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(false);
		expect(buttonTag(html, "panorama-online-calibration-cancel")).toBe("");
	});

	test("keeps technical errors and diagnostic messages out of every localized outcome", () => {
		for (const locale of ["en", "zh-CN"] as const) {
			for (const status of [
				"running",
				"success",
				"diagnostic",
				"failed",
				"cancelled",
				"reset",
			] as const) {
				const state: OnlineCalibrationUiState = {
					status,
					progress: 1,
					mediaId: "media",
					error:
						status === "failed"
							? "native solver error: singular matrix"
							: undefined,
					message:
						"[observations] Only 14/21 frames have at least 24 independent observations; need 17",
				};
				const { html } = renderPanel({
					state,
					availability: { enabled: true },
					locale,
				});
				const messages = locale === "en" ? en : zhCN;
				expect(html).toContain(messages[`online_calibration.status.${status}`]);
				if (state.error) expect(html).not.toContain(state.error);
				if (state.message) expect(html).not.toContain(state.message);
			}
		}
	});

	test("does not show a success from another media", () => {
		const { html } = renderPanel({
			state: { status: "success", progress: 1, mediaId: "media-a" },
			availability: { enabled: true },
			mediaId: "media-b",
		});
		expect(html).toContain("Ready");
		expect(html).not.toContain("Calibration applied.");
		expect(html).toContain('data-status="idle"');
		expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(true);
		expect(buttonTag(html, "panorama-online-calibration-reset")).toContain(
			"No online calibration result to reset.",
		);
	});

	test("does not show a failure or diagnostic from another media", () => {
		const staleStates: OnlineCalibrationUiState[] = [
			{
				status: "failed",
				progress: 1,
				mediaId: "media-a",
				error: "solver exploded",
			},
			{
				status: "diagnostic",
				progress: 1,
				mediaId: "media-a",
				message: "result was diagnostic",
			},
		];
		for (const state of staleStates) {
			const { html } = renderPanel({
				state,
				availability: { enabled: true },
				mediaId: "media-b",
			});
			expect(html).toContain("Ready");
			expect(html).toContain('data-status="idle"');
			expect(html).not.toContain("solver exploded");
			expect(html).not.toContain("result was diagnostic");
			expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(true);
		}
	});

	test("keeps success and reset for the same media", () => {
		const { html } = renderPanel({
			state: { status: "success", progress: 1, mediaId: "media-a" },
			availability: { enabled: true },
			mediaId: "media-a",
			hasOnlineCalibration: true,
		});
		expect(html).toContain("Calibration applied.");
		expect(html).toContain('data-status="success"');
		expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(false);
	});

	test("requires a stored result before enabling reset for the same media", () => {
		const { html } = renderPanel({
			state: { status: "success", progress: 1, mediaId: "media-a" },
			availability: { enabled: true },
			mediaId: "media-a",
		});
		expect(html).toContain("Calibration applied.");
		expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(true);
	});

	test("derives reset from the panel's own media result", () => {
		const { html } = renderPanel({
			state: { status: "success", progress: 1, mediaId: "media-a" },
			availability: { enabled: true },
			mediaId: "media-b",
			hasOnlineCalibration: true,
		});
		expect(html).not.toContain("Calibration applied.");
		expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(false);
	});

	test("keeps an in-flight task visible after switching media", () => {
		const { html } = renderPanel({
			state: { status: "running", progress: 0.5, mediaId: "media-a" },
			availability: { enabled: false, reason: "busy" },
			mediaId: "media-b",
			hasOnlineCalibration: true,
		});
		expect(html).toContain("Calibrating…");
		expect(html).toContain("50%");
		expect(html).toContain('data-status="running"');
		expect(buttonTag(html, "panorama-online-calibration-cancel")).not.toBe("");
		expect(isDisabled(html, "panorama-online-calibration-start")).toBe(true);
		expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(true);
	});

	test("renders Chinese status and actions", () => {
		const { html } = renderPanel({
			state: { status: "success", progress: 1, mediaId: "media" },
			availability: { enabled: true },
			locale: "zh-CN",
			hasOnlineCalibration: true,
		});
		expect(html).toContain("在线校准");
		expect(html).toContain("校准已应用。");
		expect(html).toContain("开始校准");
		expect(html).toContain("重置");
		expect(isDisabled(html, "panorama-online-calibration-reset")).toBe(false);
	});
});
