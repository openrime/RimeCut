/**
 * Public re-exports. Everything the app touches goes through here so we
 * can move internals around without a monorepo-wide rename.
 */
export {
	DEFAULT_LOCALE,
	FALLBACK_CHAIN,
	LOCALES,
	LOCALE_LABELS,
	LOCALE_STORAGE_KEY,
	PREFERENCES_STORAGE_KEY,
	CRITICAL_NAMESPACES,
	isSupportedLocale,
	resolveLocale,
} from "./config";
export type { Locale, Namespace } from "./config";

export type { Formatter, MessageBag } from "./formatter";
export { createFormatter, flatten } from "./formatter";

export { loadBundle, loadLocaleWithFallback } from "./loader";

export {
	I18nProvider,
	useT,
	useLocale,
	useSetLocale,
	useEnsureNamespace,
	getT,
	detectBrowserLocale,
	readStoredLocale,
	mergeExternalBundles,
} from "./react";
