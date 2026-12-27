"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
	CRITICAL_NAMESPACES,
	DEFAULT_LOCALE,
	DEFAULT_LOCALE_PREFERENCE,
	FALLBACK_CHAIN,
	I18nProvider,
	detectBrowserLocale,
	loadLocaleWithFallback,
	readStoredLocalePreference,
	resolveInitialClientLocalePreference,
	resolveLocalePreference,
	type Locale,
	type LocalePreference,
	type MessageBag,
} from "@/lib/i18n";
import { usePreferencesStore } from "@/stores/preferences-store";

interface BootProps {
	/**
	 * SSR-resolved locale + preference + preloaded bundles.
	 *
	 * When omitted (Tauri app, tests) we fall back to a two-phase
	 * client-only boot: render with `DEFAULT_LOCALE` + a synthesized empty
	 * bag, then on mount detect the user's real locale preference and swap
	 * in the resolved bundles. Server-first pages MUST pass these in for a
	 * flicker-free first paint.
	 */
	ssrLocale?: Locale;
	ssrLocalePreference?: LocalePreference;
	ssrBundles?: Partial<Record<Locale, MessageBag>>;
	children: ReactNode;
}

function mergeBundles(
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

/**
 * Client-side i18n bootstrap.
 *
 * Renders `<I18nProvider>` immediately on both server and client using
 * the SSR-preloaded state, then on client mount switches to whatever the
 * user actually stored (cookie / localStorage / preferences store /
 * `navigator.language`) if different from the SSR pick.
 *
 * Persistence writes stay in `<I18nProvider>`'s `setLocale` (it stamps
 * cookie + localStorage); this component only READS.
 */
export function I18nBootstrap({
	ssrLocale,
	ssrLocalePreference,
	ssrBundles,
	children,
}: BootProps) {
	const initialLocale = ssrLocale ?? DEFAULT_LOCALE;
	const initialLocalePreference =
		ssrLocalePreference ??
		(ssrLocale !== undefined ? ssrLocale : DEFAULT_LOCALE_PREFERENCE);
	const [locale, setLocale] = useState<Locale>(initialLocale);
	const [localePreference, setLocalePreference] = useState<LocalePreference>(
		initialLocalePreference,
	);
	const [bundles, setBundles] = useState<Partial<Record<Locale, MessageBag>>>(
		ssrBundles ?? {},
	);
	// True on the SSR-first path (bundles came in via props). Tauri boots
	// with an empty bag and has to fetch its own before we can render — see
	// the effect below.
	const [ready, setReady] = useState<boolean>(ssrBundles !== undefined);
	const bootAnchorRef = useRef({
		initialLocale,
		initialLocalePreference,
		hasSsrBundles: ssrBundles !== undefined,
	});

	useEffect(() => {
		// If the server pre-loaded bundles and the client resolves to the same
		// effective locale, only synchronize preference state when needed.
		//
		// If the server did NOT pre-load (Tauri), always run one boot round
		// against the client-resolved locale, then reveal.
		let cancelled = false;
		const {
			initialLocale: anchorLocale,
			initialLocalePreference: anchorPreference,
			hasSsrBundles,
		} = bootAnchorRef.current;
		const { locale: storeLocale, setLocale: setStoreLocale } =
			usePreferencesStore.getState();
		const preference = resolveInitialClientLocalePreference(
			readStoredLocalePreference(),
			storeLocale,
		);
		const effectiveLocale = resolveLocalePreference(
			preference,
			detectBrowserLocale(),
		);
		if (hasSsrBundles && effectiveLocale === anchorLocale) {
			if (preference !== anchorPreference) {
				setLocalePreference(preference);
			}
			if (storeLocale !== preference) {
				setStoreLocale(preference);
			}
			return;
		}

		(async () => {
			const extraBundles = await loadLocaleWithFallback(
				effectiveLocale,
				CRITICAL_NAMESPACES,
				FALLBACK_CHAIN[effectiveLocale],
			);
			if (cancelled) return;
			setBundles((prev) => mergeBundles(prev, extraBundles));
			setLocalePreference(preference);
			setLocale(effectiveLocale);
			if (storeLocale !== preference) setStoreLocale(preference);
			setReady(true);
		})();

		return () => {
			cancelled = true;
		};
	}, []);

	// Tauri boot: no server bundles → hide until first fetch settles so we
	// don't paint raw keys. Server boot: `ready` starts true so this branch
	// is skipped and the tree renders immediately with server-loaded data.
	if (!ready) {
		return <div style={{ visibility: "hidden" }}>{children}</div>;
	}

	return (
		<I18nProvider
			initialLocale={locale}
			initialLocalePreference={localePreference}
			initialBundles={bundles}
		>
			{children}
		</I18nProvider>
	);
}
