/**
 * i18n configuration shared by apps/web and apps/tauri.
 *
 * NOTE: Adding a locale here requires three follow-ups:
 *   1. Add a `messages/<code>/common.json` (at minimum) — otherwise fallback
 *      swallows everything and the new locale ships silently identical to `en`.
 *   2. Add an entry in `LOCALE_LABELS` (endonym, i.e. the language's own name).
 *   3. Extend `loader.ts`'s static import map so the bundler can code-split
 *      the new locale's chunks.
 */

export type Locale =
	| "en"
	| "zh-CN"
	| "zh-TW"
	| "ja"
	| "es"
	| "de"
	| "fr"
	| "it"
	| "nl";

export const LOCALES: readonly Locale[] = [
	"en",
	"zh-CN",
	"zh-TW",
	"ja",
	"es",
	"de",
	"fr",
	"it",
	"nl",
];

export const DEFAULT_LOCALE: Locale = "en";

export const SYSTEM_LOCALE_PREFERENCE = "system" as const;

export type LocalePreference = typeof SYSTEM_LOCALE_PREFERENCE | Locale;

export const DEFAULT_LOCALE_PREFERENCE: LocalePreference =
	SYSTEM_LOCALE_PREFERENCE;

/**
 * Fallback chain: when a key is missing in `locale`, try each entry in order
 * before falling back to raw key. `en` is always the last resort, so it lives
 * implicitly at the end of every chain except its own.
 *
 * `zh-TW` prefers `zh-CN` before English — a Traditional Chinese user gets
 * Simplified Chinese as a nearer fallback than English, which is closer to
 * what a Chinese-reading user would expect on rare missing strings.
 */
export const FALLBACK_CHAIN: Record<Locale, readonly Locale[]> = {
	en: [],
	"zh-CN": ["en"],
	"zh-TW": ["zh-CN", "en"],
	ja: ["en"],
	es: ["en"],
	de: ["en"],
	fr: ["en"],
	it: ["en"],
	nl: ["en"],
};

/**
 * Display labels for the locale switcher. Uses the language's own name
 * (endonym) rather than translating "Chinese"/"Japanese"/etc into each UI
 * language — this is the industry convention and it means the switcher works
 * even when the user picked a language they don't fully read.
 */
export const LOCALE_LABELS: Record<Locale, string> = {
	en: "English",
	"zh-CN": "简体中文",
	"zh-TW": "繁體中文",
	ja: "日本語",
	es: "Español",
	de: "Deutsch",
	fr: "Français",
	it: "Italiano",
	nl: "Nederlands",
};

/**
 * Namespaces that MUST be loaded before the app can render. Every entry
 * ships in the base bundle for every session so the first paint of any
 * route can translate without an async wait.
 *
 * Keep this list tight — anything editor-scoped (heavy) will migrate to
 * a per-route `useEnsureNamespace` pattern in later phases. Total gzip
 * cost per locale here is ~5 kB right now, comfortably below the 60 kB
 * budget in the design doc.
 */
export const CRITICAL_NAMESPACES = [
	"common",
	"landing",
	"projects",
	"editor",
	"editor.dialogs",
	"editor.panels",
	"editor.params",
] as const;

export type Namespace =
	| "common"
	| "landing"
	| "projects"
	| "editor"
	| "editor.dialogs"
	| "editor.panels"
	| "editor.params";
export const LOCALE_STORAGE_KEY = "rimecut-locale";
export const PREFERENCES_STORAGE_KEY = "rimecut-preferences";

export function isSupportedLocale(v: unknown): v is Locale {
	return typeof v === "string" && (LOCALES as readonly string[]).includes(v);
}

export function isSupportedLocalePreference(v: unknown): v is LocalePreference {
	return v === SYSTEM_LOCALE_PREFERENCE || isSupportedLocale(v);
}

export function resolveLocalePreference(
	preference: LocalePreference,
	systemLocale: Locale,
): Locale {
	return preference === SYSTEM_LOCALE_PREFERENCE ? systemLocale : preference;
}

export function resolveInitialClientLocalePreference(
	storedPreference: LocalePreference | null,
	storePreference: LocalePreference,
): LocalePreference {
	if (storedPreference !== null) return storedPreference;
	return isSupportedLocalePreference(storePreference)
		? storePreference
		: DEFAULT_LOCALE_PREFERENCE;
}

/**
 * Match a free-form locale tag (e.g. `navigator.language`, `zh-Hans`, `en-GB`)
 * to one of our supported locales. Returns `null` when nothing matches;
 * callers decide whether to fall back to `DEFAULT_LOCALE`.
 */
export function resolveLocale(
	candidate: string | undefined | null,
): Locale | null {
	if (!candidate) return null;
	const lower = candidate.toLowerCase();

	// Exact match first.
	for (const loc of LOCALES) {
		if (loc.toLowerCase() === lower) return loc;
	}

	// Prefix match (e.g. "en-GB" → "en", "zh-Hans-CN" → "zh-CN").
	const primary = lower.split(/[-_]/)[0];
	if (primary === "zh") {
		// Distinguish Simplified vs Traditional. Keys we care about are
		// Hans/CN/SG (→ zh-CN) and Hant/TW/HK/MO (→ zh-TW).
		if (/hant|tw|hk|mo/.test(lower)) return "zh-TW";
		return "zh-CN";
	}
	for (const loc of LOCALES) {
		if (loc.toLowerCase() === primary) return loc;
	}

	return null;
}
