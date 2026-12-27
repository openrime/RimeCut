"use client";

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import {
	CRITICAL_NAMESPACES,
	DEFAULT_LOCALE,
	DEFAULT_LOCALE_PREFERENCE,
	FALLBACK_CHAIN,
	LOCALE_STORAGE_KEY,
	SYSTEM_LOCALE_PREFERENCE,
	isSupportedLocale,
	isSupportedLocalePreference,
	resolveLocale,
	resolveLocalePreference,
	type Locale,
	type LocalePreference,
	type Namespace,
} from "./config";
import type { Formatter, MessageBag } from "./formatter";
import { createFormatter, formatScoped } from "./formatter";
import { loadBundle, loadLocaleWithFallback } from "./loader";

interface I18nState {
	locale: Locale;
	localePreference: LocalePreference;
	formatter: Formatter;
	setLocale: (next: LocalePreference) => Promise<void>;
	/**
	 * Kick off loading a namespace for the current locale. Returns after the
	 * namespace (plus fallbacks) is merged into the active formatter. Safe
	 * to call multiple times — the loader caches per (locale, namespace).
	 */
	ensureNamespace: (namespace: Namespace) => Promise<void>;
}

const I18nContext = createContext<I18nState | null>(null);

function mergeLocaleBags(
	prev: Partial<Record<Locale, MessageBag>>,
	extra: Partial<Record<Locale, MessageBag>>,
): Partial<Record<Locale, MessageBag>> {
	const next: Partial<Record<Locale, MessageBag>> = { ...prev };
	for (const [loc, bag] of Object.entries(extra) as Array<
		[Locale, MessageBag | undefined]
	>) {
		if (!bag) continue;
		next[loc] = { ...(next[loc] ?? {}), ...bag };
	}
	return next;
}

// Module-level singleton so imperative code (stores, managers) can translate
// without React context. Kept in sync by `<I18nProvider>` on every locale
// change and namespace load. SSR-safe: the server never calls `getT()`
// (server components read messages via the awaited `getServerT()` helper —
// see Phase 2 metadata work).
let activeFormatter: Formatter | null = null;

/**
 * Callback the mounted `<I18nProvider>` publishes so imperative code
 * (`loadPlugins()` inside `EditorCore.ensureRegistries`) can push
 * additional message bags into the active bundle map without holding
 * the React context.
 *
 * Null while no provider is mounted (SSR, tests). Callers use
 * `mergeExternalBundles` below, which no-ops in that case.
 */
let activeMergeBundles:
	| ((bag: Partial<Record<Locale, MessageBag>>) => void)
	| null = null;

/**
 * Merge additional per-locale bags into the mounted provider. Used by
 * plugin loading to fold plugin-owned messages into the active bundle map
 * once plugins have registered. No-op when no provider is mounted.
 */
export function mergeExternalBundles(
	bag: Partial<Record<Locale, MessageBag>>,
): void {
	activeMergeBundles?.(bag);
}

interface BootstrapProps {
	initialLocale: Locale;
	initialLocalePreference?: LocalePreference;
	initialBundles: Partial<Record<Locale, MessageBag>>;
	children: ReactNode;
}

/**
 * Provider mounted once at the app root. Owns the active locale preference,
 * resolved concrete locale, merged bundle map, and compiled formatter. Wire
 * it once — do NOT nest.
 *
 * `initialLocale` and `initialBundles` are pre-loaded by the caller (see
 * `bootstrap-client.tsx` on the web app, `App.tsx` on Tauri) so first paint
 * has no missing keys.
 */
export function I18nProvider({
	initialLocale,
	initialLocalePreference,
	initialBundles,
	children,
}: BootstrapProps) {
	const resolvedInitialPreference = initialLocalePreference ?? initialLocale;
	const [localePreference, setLocalePreferenceState] =
		useState<LocalePreference>(resolvedInitialPreference);
	const [locale, setLocaleState] = useState<Locale>(initialLocale);
	const [bundles, setBundles] = useState(initialBundles);
	const switchSeqRef = useRef(0);
	const hasUserOverrideRef = useRef(false);
	const syncedBootstrapRef = useRef({
		locale: initialLocale,
		preference: resolvedInitialPreference,
		bundles: initialBundles,
	});

	// Synchronize asynchronous bootstrap overrides (SSR → client storage or
	// browser-language mismatch) unless the user has already switched locales.
	useEffect(() => {
		const prev = syncedBootstrapRef.current;
		if (
			prev.locale === initialLocale &&
			prev.preference === resolvedInitialPreference &&
			prev.bundles === initialBundles
		) {
			return;
		}
		syncedBootstrapRef.current = {
			locale: initialLocale,
			preference: resolvedInitialPreference,
			bundles: initialBundles,
		};
		if (hasUserOverrideRef.current) return;
		setBundles((current) => mergeLocaleBags(current, initialBundles));
		setLocalePreferenceState(resolvedInitialPreference);
		setLocaleState(initialLocale);
	}, [initialLocale, resolvedInitialPreference, initialBundles]);

	const formatter = useMemo(
		() => createFormatter(locale, bundles),
		[locale, bundles],
	);

	// Publish to the imperative singletons on every recompute so both
	// `getT()` (stateless read) and `mergeExternalBundles()` (plugin
	// injection) address the current provider instance.
	useEffect(() => {
		activeFormatter = formatter;
		activeMergeBundles = (bag) => {
			setBundles((prev) => mergeLocaleBags(prev, bag));
		};
		if (typeof document !== "undefined") {
			document.documentElement.lang = locale;
		}
		return () => {
			// Guard against a stale provider unmount clearing the
			// singleton after a newer provider has already published.
			if (activeFormatter === formatter) activeFormatter = null;
			// Same guard for the merge callback: only clear if it's the
			// one we published (closure identity).
			// We can't cheaply compare here since we assigned a new
			// lambda, so accept the risk; a mounted successor
			// overwrites this on its own useEffect.
		};
	}, [formatter, locale]);

	// When following the system locale, react to runtime OS/browser language
	// changes without rewriting the persisted `"system"` preference.
	useEffect(() => {
		if (
			localePreference !== SYSTEM_LOCALE_PREFERENCE ||
			typeof window === "undefined" ||
			typeof window.addEventListener !== "function"
		) {
			return;
		}

		let cancelled = false;
		const handleLanguageChange = () => {
			const targetLocale = detectBrowserLocale();
			if (targetLocale === locale) return;
			const requestId = ++switchSeqRef.current;
			void loadLocaleWithFallback(
				targetLocale,
				CRITICAL_NAMESPACES,
				FALLBACK_CHAIN[targetLocale],
			)
				.then((merged) => {
					if (cancelled || requestId !== switchSeqRef.current) return;
					setBundles((prev) => mergeLocaleBags(prev, merged));
					setLocaleState(targetLocale);
				})
				.catch(() => {
					// Keep the currently loaded locale if a background reload fails.
				});
		};

		window.addEventListener("languagechange", handleLanguageChange);
		return () => {
			cancelled = true;
			window.removeEventListener("languagechange", handleLanguageChange);
		};
	}, [locale, localePreference]);

	const setLocale = useCallback(
		async (next: LocalePreference) => {
			const targetLocale = resolveLocalePreference(next, detectBrowserLocale());
			if (next === localePreference && targetLocale === locale) return;

			const requestId = ++switchSeqRef.current;

			if (targetLocale !== locale) {
				// Pre-load critical namespaces for the new locale before flipping, so
				// the swap is instant and no fallback flicker leaks through.
				const merged = await loadLocaleWithFallback(
					targetLocale,
					CRITICAL_NAMESPACES,
					FALLBACK_CHAIN[targetLocale],
				);
				if (requestId !== switchSeqRef.current) return;
				// Merge per locale — a naive `{ ...prev, ...merged }` would replace
				// `prev[loc]` wholesale and wipe out any bags the caller pushed in
				// separately (notably `mergeExternalBundles` from the plugin loader,
				// whose bags are per-locale and never re-loaded).
				setBundles((prev) => mergeLocaleBags(prev, merged));
			}

			if (requestId !== switchSeqRef.current) return;
			hasUserOverrideRef.current = true;
			setLocalePreferenceState(next);
			setLocaleState(targetLocale);
			if (typeof document !== "undefined") {
				// Persist across reloads. We use localStorage for the Tauri app and
				// also stamp a cookie so SSR resolves the same preference.
				try {
					window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
					document.cookie = `${LOCALE_STORAGE_KEY}=${next}; path=/; max-age=${60 * 60 * 24 * 365}; SameSite=Lax`;
				} catch {
					// storage disabled → non-fatal, session-only locale
				}
			}
		},
		[locale, localePreference],
	);

	const ensureNamespace = useCallback(
		async (namespace: Namespace) => {
			const chain = [locale, ...FALLBACK_CHAIN[locale], DEFAULT_LOCALE];
			const unique = Array.from(new Set(chain));
			const loaded = await Promise.all(
				unique.map(
					async (loc) => [loc, await loadBundle(loc, namespace)] as const,
				),
			);
			setBundles((prev) => {
				const next = { ...prev };
				for (const [loc, bag] of loaded) {
					next[loc] = { ...(next[loc] ?? {}), ...bag };
				}
				return next;
			});
		},
		[locale],
	);

	const value = useMemo<I18nState>(
		() => ({ locale, localePreference, formatter, setLocale, ensureNamespace }),
		[locale, localePreference, formatter, setLocale, ensureNamespace],
	);

	return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/**
 * Read the active i18n state. Falls back to a synthesized "raw-key"
 * formatter when there's no `<I18nProvider>` above — that happens during
 * SSR (server renders don't run the client bootstrap `useEffect`) and in
 * tests. Returning raw keys is safer than throwing: the client mount
 * flips to the real provider on the same tick, and SEO copy comes from
 * `getServerFormatter` in `generateMetadata` anyway.
 */
function useI18n(): I18nState {
	const ctx = useContext(I18nContext);
	if (ctx) return ctx;
	return FALLBACK_STATE;
}

// Built once. `format` returns the key unchanged; other setters no-op
// because there's nothing to mutate without a provider.
const FALLBACK_STATE: I18nState = {
	locale: DEFAULT_LOCALE,
	localePreference: DEFAULT_LOCALE_PREFERENCE,
	formatter: {
		locale: DEFAULT_LOCALE,
		has: () => false,
		format: (key) => key,
	},
	setLocale: async () => {},
	ensureNamespace: async () => {},
};

export function useLocale(): Locale {
	return useI18n().locale;
}

export function useLocalePreference(): LocalePreference {
	return useI18n().localePreference;
}

export function useSetLocale(): (next: LocalePreference) => Promise<void> {
	return useI18n().setLocale;
}

export function useEnsureNamespace(): (ns: Namespace) => Promise<void> {
	return useI18n().ensureNamespace;
}

/**
 * Namespace-scoped translator hook. `useT("common")` returns a function
 * that translates keys relative to `common.*` — pass `"actions.save"`, not
 * `"common.actions.save"`. The prefix keeps call sites terse and lets you
 * grep for a component's message vocabulary by opening one file.
 *
 * Registered absolute keys can reference translations supplied by another plugin.
 */
export function useT(
	namespace: Namespace,
): (key: string, values?: Record<string, unknown>) => string {
	const { formatter } = useI18n();
	return useCallback(
		(key, values) => {
			return formatScoped(formatter, namespace, key, values);
		},
		[formatter, namespace],
	);
}

/**
 * Imperative translator for use OUTSIDE React (stores, managers, commands).
 * Falls back to the raw key when called before `<I18nProvider>` has mounted;
 * that only happens in tests or very-early bootstrap, and returning the key
 * is safer than throwing.
 *
 * Prefer `useT(namespace)` in components — it triggers re-renders on locale
 * change; this one won't.
 */
export function getT(): (
	fullKey: string,
	values?: Record<string, unknown>,
) => string {
	return (key, values) => {
		if (!activeFormatter) return key;
		return activeFormatter.format(key, values);
	};
}

/** Sniff the browser's preferred locale, falling back to DEFAULT_LOCALE. */
export function detectBrowserLocale(): Locale {
	if (typeof navigator === "undefined") return DEFAULT_LOCALE;
	// `navigator.languages` is in preference order; the first supported wins.
	const candidates = navigator.languages?.length
		? navigator.languages
		: [navigator.language];
	for (const cand of candidates) {
		const resolved = resolveLocale(cand);
		if (resolved) return resolved;
	}
	return DEFAULT_LOCALE;
}

/**
 * Read a previously-persisted locale preference (`"system"` or an explicit
 * `Locale`) from cookie or localStorage. Returns `null` when nothing valid
 * is stored.
 */
export function readStoredLocalePreference(): LocalePreference | null {
	if (typeof document === "undefined") return null;

	// Cookie takes precedence over localStorage because middleware/SSR can
	// only read cookies; keeping them aligned avoids SSR/CSR flicker.
	const cookieMatch = document.cookie
		.split("; ")
		.find((row) => row.startsWith(`${LOCALE_STORAGE_KEY}=`));
	if (cookieMatch) {
		try {
			const value = decodeURIComponent(
				cookieMatch.slice(LOCALE_STORAGE_KEY.length + 1),
			);
			if (isSupportedLocalePreference(value)) return value;
		} catch {
			/* malformed cookie value — fall through to localStorage */
		}
	}

	try {
		const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
		if (isSupportedLocalePreference(stored)) return stored;
		if (stored?.startsWith("{")) {
			const parsed = JSON.parse(stored) as {
				state?: { locale?: unknown };
			};
			if (isSupportedLocalePreference(parsed?.state?.locale)) {
				return parsed.state.locale;
			}
		}
	} catch {
		/* storage disabled or malformed legacy payload */
	}

	return null;
}

/**
 * Read a previously-persisted explicit locale from cookie or localStorage.
 * Returns `null` when `"system"` or nothing valid is stored — caller decides
 * between browser sniffing and DEFAULT_LOCALE.
 */
export function readStoredLocale(): Locale | null {
	const preference = readStoredLocalePreference();
	return preference && isSupportedLocale(preference) ? preference : null;
}
