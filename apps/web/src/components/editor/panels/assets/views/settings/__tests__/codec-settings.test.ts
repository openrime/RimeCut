import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { CodecRouterSnapshot } from "@rimecut/api";
import { toast } from "sonner";
import { FALLBACK_CHAIN, LOCALES } from "@/lib/i18n/config";
import { createFormatter, formatScoped } from "@/lib/i18n/formatter";
import { loadBundle, loadLocaleWithFallback } from "@/lib/i18n/loader";
import {
	applyCodecBackendSelection,
	PRORES_CODEC_OVERRIDE_TOAST_ID,
	showProresCodecOverrideToast,
} from "../codec-settings";

function createRouterSnapshot(
	overrides?: Partial<CodecRouterSnapshot>,
): CodecRouterSnapshot {
	return {
		configured: "web",
		selected: "web",
		epoch: 1,
		terminalError: null,
		capabilities: null,
		autoFallbackCount: 0,
		...overrides,
	};
}

const restores: Array<() => void> = [];

afterEach(() => {
	while (restores.length > 0) {
		restores.pop()?.();
	}
});

describe("CodecSettings unified ProRes override toast", () => {
	test("shows localized warning toast and skips redundant switch on Windows when assets contain ProRes", async () => {
		const toastWarning = spyOn(toast, "warning").mockImplementation(
			() => PRORES_CODEC_OVERRIDE_TOAST_ID,
		);
		restores.push(() => toastWarning.mockRestore());

		const bags = await loadLocaleWithFallback(
			"zh-CN",
			["editor.panels"],
			FALLBACK_CHAIN["zh-CN"],
		);
		const formatter = createFormatter("zh-CN", bags);
		const t = (key: string) => formatScoped(formatter, "editor.panels", key);

		const setCodecBackendCalls: string[] = [];
		const selectCalls: string[] = [];
		const switchingTransitions: boolean[] = [];

		await applyCodecBackendSelection({
			requestedPreference: "native",
			platform: "windows",
			mediaAssets: [{ videoCodec: "hevc" }, { videoCodec: "prores" }],
			routerSnapshot: createRouterSnapshot(),
			setCodecBackend: (preference) => {
				setCodecBackendCalls.push(preference);
			},
			selectCodecBackend: async (preference) => {
				selectCalls.push(preference);
				return true;
			},
			setSwitching: (value) => {
				switchingTransitions.push(value);
			},
			notifyOverride: (reason) =>
				showProresCodecOverrideToast({
					reason,
					t,
				}),
		});

		expect(toastWarning).toHaveBeenCalledTimes(1);
		expect(toastWarning).toHaveBeenCalledWith("无法切换至原生编解码器", {
			id: PRORES_CODEC_OVERRIDE_TOAST_ID,
			description:
				"当前项目素材包含 ProRes 视频，本平台原生后端不支持 ProRes，已保持统一使用 WebCodecs（预览与导出均生效）。",
		});
		expect(setCodecBackendCalls).toHaveLength(0);
		expect(selectCalls).toHaveLength(0);
		expect(switchingTransitions).toHaveLength(0);
	});

	test("still activates enforced WebCodecs backend after warning when backend is in a failed or unselected state", async () => {
		const toastWarning = spyOn(toast, "warning").mockImplementation(
			() => PRORES_CODEC_OVERRIDE_TOAST_ID,
		);
		restores.push(() => toastWarning.mockRestore());

		const bags = await loadLocaleWithFallback(
			"en",
			["editor.panels"],
			FALLBACK_CHAIN.en,
		);
		const formatter = createFormatter("en", bags);
		const t = (key: string) => formatScoped(formatter, "editor.panels", key);

		const selectCalls: string[] = [];
		const switchingTransitions: boolean[] = [];

		await applyCodecBackendSelection({
			requestedPreference: "native",
			platform: "windows",
			mediaAssets: [{ videoCodec: "prores" }],
			routerSnapshot: createRouterSnapshot({
				configured: "web",
				selected: null,
				epoch: 2,
				terminalError: {
					code: "runtime-initialization-failed",
					recoverable: false,
					platformDetail: "failed earlier",
				},
			}),
			setCodecBackend: () => {
				throw new Error("saved preference must not change for ProRes override");
			},
			selectCodecBackend: async (preference) => {
				selectCalls.push(preference);
				return true;
			},
			setSwitching: (value) => {
				switchingTransitions.push(value);
			},
			notifyOverride: (reason) =>
				showProresCodecOverrideToast({
					reason,
					t,
				}),
		});

		expect(toastWarning).toHaveBeenCalledTimes(1);
		expect(toastWarning).toHaveBeenCalledWith(
			"Cannot switch codec backend to Native",
			{
				id: PRORES_CODEC_OVERRIDE_TOAST_ID,
				description:
					"Project assets contain ProRes video, which the Native backend does not support on this platform. Keeping WebCodecs active for both preview and export.",
			},
		);
		expect(selectCalls).toEqual(["web"]);
		expect(switchingTransitions).toEqual([true, false]);
	});

	test("shows Apple Native lock warning when requesting WebCodecs on macOS with ProRes assets", async () => {
		const toastWarning = spyOn(toast, "warning").mockImplementation(
			() => PRORES_CODEC_OVERRIDE_TOAST_ID,
		);
		restores.push(() => toastWarning.mockRestore());

		const bags = await loadLocaleWithFallback(
			"en",
			["editor.panels"],
			FALLBACK_CHAIN.en,
		);
		const formatter = createFormatter("en", bags);
		const t = (key: string) => formatScoped(formatter, "editor.panels", key);

		const selectCalls: string[] = [];

		await applyCodecBackendSelection({
			requestedPreference: "web",
			platform: "macos",
			mediaAssets: [{ videoCodec: "prores" }],
			routerSnapshot: createRouterSnapshot({
				configured: "native",
				selected: "native",
				epoch: 1,
			}),
			setCodecBackend: () => {
				throw new Error("saved preference must not change for ProRes override");
			},
			selectCodecBackend: async (preference) => {
				selectCalls.push(preference);
				return true;
			},
			setSwitching: () => {},
			notifyOverride: (reason) =>
				showProresCodecOverrideToast({
					reason,
					t,
				}),
		});

		expect(toastWarning).toHaveBeenCalledTimes(1);
		expect(toastWarning).toHaveBeenCalledWith(
			"Cannot switch codec backend to WebCodecs",
			{
				id: PRORES_CODEC_OVERRIDE_TOAST_ID,
				description:
					"Project assets contain ProRes video, which uses the unified Native codec pipeline on Apple platforms.",
			},
		);
		expect(selectCalls).toHaveLength(0);
	});

	test("does not show ProRes warning for non-ProRes switches or WebCodecs retries", async () => {
		const toastWarning = spyOn(toast, "warning").mockImplementation(
			() => PRORES_CODEC_OVERRIDE_TOAST_ID,
		);
		restores.push(() => toastWarning.mockRestore());

		const persisted: string[] = [];
		const selected: string[] = [];

		// Retrying WebCodecs on Windows with ProRes runs without override warning.
		await applyCodecBackendSelection({
			requestedPreference: "web",
			platform: "windows",
			mediaAssets: [{ videoCodec: "prores" }],
			routerSnapshot: createRouterSnapshot({
				configured: "web",
				selected: null,
				epoch: 3,
				terminalError: {
					code: "decode-failed",
					recoverable: true,
				},
			}),
			setCodecBackend: (preference) => {
				persisted.push(preference);
			},
			selectCodecBackend: async (preference) => {
				selected.push(preference);
				return true;
			},
			setSwitching: () => {},
			notifyOverride: () => {
				throw new Error("matching backend retry must not trigger warning");
			},
		});

		// Non-ProRes project switches backend to Native normally and persists preference.
		await applyCodecBackendSelection({
			requestedPreference: "native",
			platform: "windows",
			mediaAssets: [{ videoCodec: "hevc" }],
			routerSnapshot: createRouterSnapshot(),
			setCodecBackend: (preference) => {
				persisted.push(preference);
			},
			selectCodecBackend: async (preference) => {
				selected.push(preference);
				return true;
			},
			setSwitching: () => {},
			notifyOverride: () => {
				throw new Error("non-ProRes project must not trigger warning");
			},
		});

		expect(toastWarning).not.toHaveBeenCalled();
		expect(persisted).toEqual(["native"]);
		expect(selected).toEqual(["web", "native"]);
	});

	test("provides unified codec settings and ProRes lock translations in every supported locale", async () => {
		const keys = [
			"backend",
			"encode_unavailable_web_fallback",
			"prores_web_locked_title",
			"prores_web_locked_description",
			"prores_native_locked_title",
			"prores_native_locked_description",
		] as const;

		for (const locale of LOCALES) {
			const bundle = await loadBundle(locale, "editor.panels");
			for (const key of keys) {
				const fullKey = `editor.panels.assets.settings.codecs.${key}`;
				expect(bundle[fullKey]).toBeString();
				expect(bundle[fullKey]?.length).toBeGreaterThan(0);
			}
		}
	});
});
