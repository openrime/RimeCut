"use client";

import { useEffect, useState, type ReactNode } from "react";
import {
	CRITICAL_NAMESPACES,
	DEFAULT_LOCALE,
	FALLBACK_CHAIN,
	I18nProvider,
	detectBrowserLocale,
	loadLocaleWithFallback,
	readStoredLocale,
	type Locale,
	type MessageBag,
} from "@/lib/i18n";
import { usePreferencesStore } from "@/stores/preferences-store";

interface BootProps {
	/**
	 * SSR-resolved locale + preloaded bundles.
	 *
	 * When omitted (Tauri app, tests) we fall back to a two-phase
	 * client-only boot: render with `DEFAULT_LOCALE` + a synthesized empty
	 * bag, then on mount detect the user's real locale and swap in the
	 * bundles. Server-first pages MUST pass these in for a flicker-free
	 * first paint.
	 */
	ssrLocale?: Locale;
	ssrBundles?: Partial<Record<Locale, MessageBag>>;
	children: ReactNode;
}

/**
 * Client-side i18n bootstrap.
 *
 * Renders `<I18nProvider>` immediately on both server and client using
 * the SSR-preloaded state, then on client mount switches to whatever the
 * user actually stored (cookie / localStorage / `navigator.language`) if
 * different from the SSR pick.
 *
 * Persistence writes stay in `<I18nProvider>`'s `setLocale` (it stamps
 * cookie + localStorage); this component only READS.
 */
export function I18nBootstrap({ ssrLocale, ssrBundles, children }: BootProps) {
	const initialLocale = ssrLocale ?? DEFAULT_LOCALE;
	const [locale, setLocale] = useState<Locale>(initialLocale);
	const [bundles, setBundles] = useState<Partial<Record<Locale, MessageBag>>>(
		ssrBundles ?? {},
	);
	// True on the SSR-first path (bundles came in via props). Tauri boots
	// with an empty bag and has to fetch its own before we can render — see
	// the effect below.
	const [ready, setReady] = useState<boolean>(ssrBundles !== undefined);
	const setStoreLocale = usePreferencesStore((s) => s.setLocale);
	const storeLocale = usePreferencesStore((s) => s.locale);

	useEffect(() => {
		// If the server pre-loaded bundles and the client wants the same
		// locale, nothing to do. If the client wants a different locale
		// (localStorage / browser detect), fetch that bundle and swap.
		//
		// If the server did NOT pre-load (Tauri), always run one boot round
		// against the client-detected locale, then reveal.
		let cancelled = false;
		const preferred =
			readStoredLocale() ??
			(storeLocale !== DEFAULT_LOCALE ? storeLocale : detectBrowserLocale());
		if (ready && preferred === initialLocale) return;

		(async () => {
			const extraBundles = await loadLocaleWithFallback(
				preferred,
				CRITICAL_NAMESPACES,
				FALLBACK_CHAIN[preferred],
			);
			if (cancelled) return;
			setBundles((prev) => ({ ...prev, ...extraBundles }));
			setLocale(preferred);
			if (storeLocale !== preferred) setStoreLocale(preferred);
			setReady(true);
		})();

		return () => {
			cancelled = true;
		};
		// Bootstrap runs once against the SSR-provided anchor.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// Tauri boot: no server bundles → hide until first fetch settles so we
	// don't paint raw keys. Server boot: `ready` starts true so this branch
	// is skipped and the tree renders immediately with server-loaded data.
	if (!ready) {
		return <div style={{ visibility: "hidden" }}>{children}</div>;
	}

	return (
		<I18nProvider initialLocale={locale} initialBundles={bundles}>
			{children}
		</I18nProvider>
	);
}
