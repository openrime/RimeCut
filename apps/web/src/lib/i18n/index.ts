/**
 * Public re-exports. Everything the app touches goes through here so we
 * can move internals around without a monorepo-wide rename.
 */
export {
	DEFAULT_LOCALE,
	DEFAULT_LOCALE_PREFERENCE,
	FALLBACK_CHAIN,
	LOCALES,
	LOCALE_LABELS,
	LOCALE_STORAGE_KEY,
	PREFERENCES_STORAGE_KEY,
	SYSTEM_LOCALE_PREFERENCE,
	CRITICAL_NAMESPACES,
	isSupportedLocale,
	isSupportedLocalePreference,
	resolveInitialClientLocalePreference,
	resolveLocale,
	resolveLocalePreference,
} from "./config";
export type { Locale, LocalePreference, Namespace } from "./config";

export type { Formatter, MessageBag } from "./formatter";
export { createFormatter, flatten } from "./formatter";

export { loadBundle, loadLocaleWithFallback } from "./loader";

export {
	I18nProvider,
	useT,
	useLocale,
	useLocalePreference,
	useSetLocale,
	useEnsureNamespace,
	getT,
	detectBrowserLocale,
	readStoredLocale,
	readStoredLocalePreference,
	mergeExternalBundles,
} from "./react";
