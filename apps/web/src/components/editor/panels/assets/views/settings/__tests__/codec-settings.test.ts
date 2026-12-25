import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { CodecRouterSnapshot } from "@rimecut/api";
import { toast } from "sonner";
import { FALLBACK_CHAIN, LOCALES } from "@/lib/i18n/config";
import { createFormatter, formatScoped } from "@/lib/i18n/formatter";
import { loadBundle, loadLocaleWithFallback } from "@/lib/i18n/loader";
import {
	applyCodecBackendSelection,
	PRORES_DECODE_OVERRIDE_TOAST_ID,
	showProresDecodeOverrideToast,
} from "../codec-settings";

function createRouterSnapshot(
	overrides?: Partial<CodecRouterSnapshot>,
): CodecRouterSnapshot {
	return {
		decode: {
			configured: "web",
			selected: "web",
			epoch: 1,
			terminalError: null,
			capabilities: null,
		},
		encode: {
			configured: "web",
			selected: "web",
			epoch: 1,
			terminalError: null,
			capabilities: null,
		},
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

describe("CodecSettings ProRes decode override toast", () => {
	test("shows localized warning toast and skips redundant decode switch on Windows when assets contain ProRes", async () => {
		const toastWarning = spyOn(toast, "warning").mockImplementation(
			() => PRORES_DECODE_OVERRIDE_TOAST_ID,
		);
		restores.push(() => toastWarning.mockRestore());

		const bags = await loadLocaleWithFallback(
			"zh-CN",
			["editor.panels"],
			FALLBACK_CHAIN["zh-CN"],
		);
		const formatter = createFormatter("zh-CN", bags);
		const t = (key: string) => formatScoped(formatter, "editor.panels", key);

		const setCodecBackendCalls: Array<{
			operation: string;
			preference: string;
		}> = [];
		const selectCalls: Array<{ operation: string; preference: string }> = [];
		const switchingTransitions: Array<string | null> = [];

		await applyCodecBackendSelection({
			operation: "decode",
			requestedPreference: "native",
			platform: "windows",
			mediaAssets: [{ videoCodec: "hevc" }, { videoCodec: "prores" }],
			routerSnapshot: createRouterSnapshot(),
			setCodecBackend: (operation, preference) => {
				setCodecBackendCalls.push({ operation, preference });
			},
			selectCodecBackend: async (operation, preference) => {
				selectCalls.push({ operation, preference });
				return true;
			},
			setSwitching: (value) => {
				switchingTransitions.push(value);
			},
			notifyOverride: (reason) =>
				showProresDecodeOverrideToast({
					reason,
					t,
				}),
		});

		expect(toastWarning).toHaveBeenCalledTimes(1);
		expect(toastWarning).toHaveBeenCalledWith("无法切换至原生解码", {
			id: PRORES_DECODE_OVERRIDE_TOAST_ID,
			description:
				"当前项目素材包含 ProRes 视频，本平台原生解码不支持 ProRes，已保持使用 WebCodecs 解码。",
		});
		expect(setCodecBackendCalls).toHaveLength(0);
		expect(selectCalls).toHaveLength(0);
		expect(switchingTransitions).toHaveLength(0);
	});

	test("still activates enforced WebCodecs backend after warning when decode is in a failed or unselected state", async () => {
		const toastWarning = spyOn(toast, "warning").mockImplementation(
			() => PRORES_DECODE_OVERRIDE_TOAST_ID,
		);
		restores.push(() => toastWarning.mockRestore());

		const bags = await loadLocaleWithFallback(
			"en",
			["editor.panels"],
			FALLBACK_CHAIN.en,
		);
		const formatter = createFormatter("en", bags);
		const t = (key: string) => formatScoped(formatter, "editor.panels", key);

		const selectCalls: Array<{ operation: string; preference: string }> = [];
		const switchingTransitions: Array<string | null> = [];

		await applyCodecBackendSelection({
			operation: "decode",
			requestedPreference: "native",
			platform: "windows",
			mediaAssets: [{ videoCodec: "prores" }],
			routerSnapshot: createRouterSnapshot({
				decode: {
					configured: "web",
					selected: null,
					epoch: 2,
					terminalError: {
						code: "runtime-initialization-failed",
						recoverable: false,
						platformDetail: "failed earlier",
					},
					capabilities: null,
				},
			}),
			setCodecBackend: () => {
				throw new Error("saved preference must not change for ProRes override");
			},
			selectCodecBackend: async (operation, preference) => {
				selectCalls.push({ operation, preference });
				return true;
			},
			setSwitching: (value) => {
				switchingTransitions.push(value);
			},
			notifyOverride: (reason) =>
				showProresDecodeOverrideToast({
					reason,
					t,
				}),
		});

		expect(toastWarning).toHaveBeenCalledTimes(1);
		expect(toastWarning).toHaveBeenCalledWith(
			"Cannot switch decode to Native",
			{
				id: PRORES_DECODE_OVERRIDE_TOAST_ID,
				description:
					"Project assets contain ProRes video, which Native decoding does not support on this platform. Keeping WebCodecs active.",
			},
		);
		expect(selectCalls).toEqual([{ operation: "decode", preference: "web" }]);
		expect(switchingTransitions).toEqual(["decode", null]);
	});

	test("shows Apple Native lock warning when requesting WebCodecs on macOS with ProRes assets", async () => {
		const toastWarning = spyOn(toast, "warning").mockImplementation(
			() => PRORES_DECODE_OVERRIDE_TOAST_ID,
		);
		restores.push(() => toastWarning.mockRestore());

		const bags = await loadLocaleWithFallback(
			"en",
			["editor.panels"],
			FALLBACK_CHAIN.en,
		);
		const formatter = createFormatter("en", bags);
		const t = (key: string) => formatScoped(formatter, "editor.panels", key);

		const selectCalls: Array<{ operation: string; preference: string }> = [];

		await applyCodecBackendSelection({
			operation: "decode",
			requestedPreference: "web",
			platform: "macos",
			mediaAssets: [{ videoCodec: "prores" }],
			routerSnapshot: createRouterSnapshot({
				decode: {
					configured: "native",
					selected: "native",
					epoch: 1,
					terminalError: null,
					capabilities: null,
				},
			}),
			setCodecBackend: () => {
				throw new Error("saved preference must not change for ProRes override");
			},
			selectCodecBackend: async (operation, preference) => {
				selectCalls.push({ operation, preference });
				return true;
			},
			setSwitching: () => {},
			notifyOverride: (reason) =>
				showProresDecodeOverrideToast({
					reason,
					t,
				}),
		});

		expect(toastWarning).toHaveBeenCalledTimes(1);
		expect(toastWarning).toHaveBeenCalledWith(
			"Cannot switch decode to WebCodecs",
			{
				id: PRORES_DECODE_OVERRIDE_TOAST_ID,
				description:
					"Project assets contain ProRes video, which uses the unified Native decode pipeline on Apple platforms.",
			},
		);
		expect(selectCalls).toHaveLength(0);
	});

	test("does not show ProRes warning for encode switches or non-ProRes decode switches or WebCodecs retries", async () => {
		const toastWarning = spyOn(toast, "warning").mockImplementation(
			() => PRORES_DECODE_OVERRIDE_TOAST_ID,
		);
		restores.push(() => toastWarning.mockRestore());

		const persisted: Array<{ operation: string; preference: string }> = [];
		const selected: Array<{ operation: string; preference: string }> = [];

		// Encode can switch to Native even when ProRes assets are present.
		await applyCodecBackendSelection({
			operation: "encode",
			requestedPreference: "native",
			platform: "windows",
			mediaAssets: [{ videoCodec: "prores" }],
			routerSnapshot: createRouterSnapshot(),
			setCodecBackend: (operation, preference) => {
				persisted.push({ operation, preference });
			},
			selectCodecBackend: async (operation, preference) => {
				selected.push({ operation, preference });
				return true;
			},
			setSwitching: () => {},
			notifyOverride: () => {
				throw new Error("encode must not trigger ProRes decode override");
			},
		});

		// Retrying WebCodecs on Windows with ProRes runs without override warning.
		await applyCodecBackendSelection({
			operation: "decode",
			requestedPreference: "web",
			platform: "windows",
			mediaAssets: [{ videoCodec: "prores" }],
			routerSnapshot: createRouterSnapshot({
				decode: {
					configured: "web",
					selected: null,
					epoch: 3,
					terminalError: {
						code: "decode-failed",
						recoverable: true,
					},
					capabilities: null,
				},
			}),
			setCodecBackend: (operation, preference) => {
				persisted.push({ operation, preference });
			},
			selectCodecBackend: async (operation, preference) => {
				selected.push({ operation, preference });
				return true;
			},
			setSwitching: () => {},
			notifyOverride: () => {
				throw new Error("matching backend retry must not trigger warning");
			},
		});

		// Non-ProRes project switches decode to Native normally and persists preference.
		await applyCodecBackendSelection({
			operation: "decode",
			requestedPreference: "native",
			platform: "windows",
			mediaAssets: [{ videoCodec: "hevc" }],
			routerSnapshot: createRouterSnapshot(),
			setCodecBackend: (operation, preference) => {
				persisted.push({ operation, preference });
			},
			selectCodecBackend: async (operation, preference) => {
				selected.push({ operation, preference });
				return true;
			},
			setSwitching: () => {},
			notifyOverride: () => {
				throw new Error("non-ProRes project must not trigger warning");
			},
		});

		expect(toastWarning).not.toHaveBeenCalled();
		expect(persisted).toEqual([
			{ operation: "encode", preference: "native" },
			{ operation: "decode", preference: "native" },
		]);
		expect(selected).toEqual([
			{ operation: "encode", preference: "native" },
			{ operation: "decode", preference: "web" },
			{ operation: "decode", preference: "native" },
		]);
	});

	test("provides ProRes decode lock toast translations in every supported locale", async () => {
		const keys = [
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
