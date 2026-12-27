import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageMenuRadioGroup } from "@/components/editor/language-sub-menu";
import {
	DropdownMenu,
	DropdownMenuSub,
	DropdownMenuSubContent,
} from "@/components/ui/dropdown-menu";
import {
	DEFAULT_LOCALE_PREFERENCE,
	I18nProvider,
	LOCALES,
	LOCALE_LABELS,
	SYSTEM_LOCALE_PREFERENCE,
	isSupportedLocale,
	isSupportedLocalePreference,
	loadBundle,
	resolveInitialClientLocalePreference,
	resolveLocalePreference,
} from "../index";
import {
	resolveAcceptLanguage,
	resolveServerLocaleFromRequest,
} from "../server";

describe("locale preference (Follow system)", () => {
	test("distinguishes concrete Locale values from LocalePreference including system", () => {
		expect(DEFAULT_LOCALE_PREFERENCE).toBe(SYSTEM_LOCALE_PREFERENCE);
		expect(isSupportedLocale(SYSTEM_LOCALE_PREFERENCE)).toBe(false);
		expect(isSupportedLocalePreference(SYSTEM_LOCALE_PREFERENCE)).toBe(true);
		for (const locale of LOCALES) {
			expect(isSupportedLocale(locale)).toBe(true);
			expect(isSupportedLocalePreference(locale)).toBe(true);
		}
		expect(isSupportedLocalePreference("xx-YY")).toBe(false);
		expect(isSupportedLocalePreference(null)).toBe(false);
	});

	test("resolves system preference to host locale and preserves explicit choices", () => {
		expect(resolveLocalePreference("system", "zh-CN")).toBe("zh-CN");
		expect(resolveLocalePreference("system", "ja")).toBe("ja");
		expect(resolveLocalePreference("en", "zh-CN")).toBe("en");
		expect(resolveLocalePreference("zh-TW", "en")).toBe("zh-TW");
	});

	test("prioritizes stored preference (including system) over preferences store", () => {
		expect(resolveInitialClientLocalePreference("system", "ja")).toBe("system");
		expect(resolveInitialClientLocalePreference("zh-CN", "system")).toBe(
			"zh-CN",
		);
		expect(resolveInitialClientLocalePreference(null, "system")).toBe("system");
		expect(resolveInitialClientLocalePreference(null, "fr")).toBe("fr");
	});

	test("resolves server request cookies and Accept-Language with system default", () => {
		expect(
			resolveServerLocaleFromRequest(undefined, "zh-CN,zh;q=0.9,en;q=0.8"),
		).toEqual({
			localePreference: "system",
			locale: "zh-CN",
		});
		expect(resolveServerLocaleFromRequest("system", "ja,en;q=0.8")).toEqual({
			localePreference: "system",
			locale: "ja",
		});
		expect(resolveServerLocaleFromRequest("system", null)).toEqual({
			localePreference: "system",
			locale: "en",
		});
		expect(resolveServerLocaleFromRequest("zh-TW", "en-US")).toEqual({
			localePreference: "zh-TW",
			locale: "zh-TW",
		});
		expect(resolveServerLocaleFromRequest("en", "zh-CN")).toEqual({
			localePreference: "en",
			locale: "en",
		});
		expect(resolveServerLocaleFromRequest("%E0%A4%A", "de-DE")).toEqual({
			localePreference: "system",
			locale: "de",
		});
		expect(resolveAcceptLanguage("zh-Hant-TW,en;q=0.8")).toBe("zh-TW");
	});

	test("provides localized language.follow_system across all nine locales", async () => {
		const en = await loadBundle("en", "common");
		const zhCN = await loadBundle("zh-CN", "common");
		expect(en["common.language.follow_system"]).toBe("Follow system");
		expect(zhCN["common.language.follow_system"]).toBe("跟随系统");

		for (const locale of LOCALES) {
			const bag = await loadBundle(locale, "common");
			expect(
				bag["common.language.follow_system"]?.trim().length,
				`${locale} missing language.follow_system`,
			).toBeGreaterThan(0);
		}
	});

	test("renders LanguageMenuRadioGroup with Follow system checked when preference is system", async () => {
		const zhCN = await loadBundle("zh-CN", "common");
		const html = renderToStaticMarkup(
			<I18nProvider
				initialLocale="zh-CN"
				initialLocalePreference="system"
				initialBundles={{ "zh-CN": zhCN }}
			>
				<DropdownMenu defaultOpen>
					<DropdownMenuSub defaultOpen>
						<DropdownMenuSubContent forceMount>
							<LanguageMenuRadioGroup />
						</DropdownMenuSubContent>
					</DropdownMenuSub>
				</DropdownMenu>
			</I18nProvider>,
		);

		expect(html).toContain("跟随系统");
		expect(html).toContain('aria-checked="true"');
		expect(html).toContain('data-state="checked"');
		const followSystemIdx = html.indexOf("跟随系统");
		const englishIdx = html.indexOf(LOCALE_LABELS.en);
		const zhCnIdx = html.indexOf(LOCALE_LABELS["zh-CN"]);
		expect(followSystemIdx).toBeGreaterThan(-1);
		expect(englishIdx).toBeGreaterThan(followSystemIdx);
		expect(zhCnIdx).toBeGreaterThan(followSystemIdx);
		// Checked item is Follow system rather than the concrete zh-CN item.
		const checkedMatch = html.match(
			/<div[^>]*role="menuitemradio"[^>]*aria-checked="true"[^>]*>([\s\S]*?)<\/div>/,
		);
		expect(checkedMatch?.[1]).toContain("跟随系统");
		expect(checkedMatch?.[1]).not.toContain(LOCALE_LABELS["zh-CN"]);
	});

	test("renders concrete locale checked and Follow system unchecked when pinned", async () => {
		const zhCN = await loadBundle("zh-CN", "common");
		const html = renderToStaticMarkup(
			<I18nProvider
				initialLocale="zh-CN"
				initialLocalePreference="zh-CN"
				initialBundles={{ "zh-CN": zhCN }}
			>
				<DropdownMenu defaultOpen>
					<DropdownMenuSub defaultOpen>
						<DropdownMenuSubContent forceMount>
							<LanguageMenuRadioGroup />
						</DropdownMenuSubContent>
					</DropdownMenuSub>
				</DropdownMenu>
			</I18nProvider>,
		);

		const checkedMatch = html.match(
			/<div[^>]*role="menuitemradio"[^>]*aria-checked="true"[^>]*>([\s\S]*?)<\/div>/,
		);
		expect(checkedMatch?.[1]).toContain(LOCALE_LABELS["zh-CN"]);
		expect(checkedMatch?.[1]).not.toContain("跟随系统");
	});

	test("reads system and concrete preferences from cookie, localStorage, and legacy snapshots", async () => {
		const source = `
			const memory = new Map();
			Object.defineProperty(globalThis, "localStorage", {
				value: {
					getItem: (key) => memory.get(key) ?? null,
					setItem: (key, value) => memory.set(key, value),
					removeItem: (key) => memory.delete(key),
				},
				configurable: true,
			});
			Object.defineProperty(globalThis, "window", {
				value: globalThis,
				configurable: true,
			});
			const doc = { cookie: "" };
			Object.defineProperty(globalThis, "document", {
				value: doc,
				configurable: true,
			});
			const {
				LOCALE_STORAGE_KEY,
				readStoredLocale,
				readStoredLocalePreference,
			} = await import(${JSON.stringify(new URL("../index.ts", import.meta.url).href)});

			memory.set(LOCALE_STORAGE_KEY, "zh-CN");
			doc.cookie = LOCALE_STORAGE_KEY + "=system";
			const cookieSystem = {
				pref: readStoredLocalePreference(),
				locale: readStoredLocale(),
			};

			doc.cookie = LOCALE_STORAGE_KEY + "=%E0%A4%A";
			const malformedCookieFallsBack = {
				pref: readStoredLocalePreference(),
				locale: readStoredLocale(),
			};

			doc.cookie = "";
			memory.set(LOCALE_STORAGE_KEY, "system");
			const storageSystem = {
				pref: readStoredLocalePreference(),
				locale: readStoredLocale(),
			};

			memory.set(
				LOCALE_STORAGE_KEY,
				JSON.stringify({ state: { locale: "system" }, version: 1 }),
			);
			const legacyJsonSystem = {
				pref: readStoredLocalePreference(),
				locale: readStoredLocale(),
			};

			console.log(JSON.stringify({
				cookieSystem,
				malformedCookieFallsBack,
				storageSystem,
				legacyJsonSystem,
			}));
		`;
		const child = Bun.spawn([process.execPath, "--eval", source], {
			cwd: import.meta.dir,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(exit, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual({
			cookieSystem: { pref: "system", locale: null },
			malformedCookieFallsBack: { pref: "zh-CN", locale: "zh-CN" },
			storageSystem: { pref: "system", locale: null },
			legacyJsonSystem: { pref: "system", locale: null },
		});
	});
});
