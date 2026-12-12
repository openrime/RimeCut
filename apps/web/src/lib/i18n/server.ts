import { cookies, headers } from "next/headers";
import {
	CRITICAL_NAMESPACES,
	DEFAULT_LOCALE,
	FALLBACK_CHAIN,
	LOCALE_STORAGE_KEY,
	isSupportedLocale,
	resolveLocale,
	type Locale,
	type Namespace,
} from "./config";
import type { Formatter } from "./formatter";
import { createFormatter } from "./formatter";
import { loadLocaleWithFallback } from "./loader";

/**
 * Server-side locale resolution for the App Router. Reads (in priority):
 *   1. `rimecut-locale` cookie stamped by the client `<I18nProvider>`.
 *   2. `Accept-Language` header — best-effort, first tag that matches.
 *   3. DEFAULT_LOCALE.
 *
 * Runs during SSR so the `<html lang="...">` we emit matches what the
 * client will settle on, avoiding a paint flicker. The client
 * `<I18nBootstrap>` still gets the final call — user changes are cookie
 * writes, so next navigation matches immediately.
 */
export async function getServerLocale(): Promise<Locale> {
	const cookieStore = await cookies();
	const raw = cookieStore.get(LOCALE_STORAGE_KEY)?.value;
	if (raw && isSupportedLocale(raw)) return raw;

	const hdrs = await headers();
	const accept = hdrs.get("accept-language");
	if (accept) {
		// Accept-Language: "zh-CN,zh;q=0.9,en;q=0.8" — walk in order, take
		// the first supported match. `resolveLocale` handles both exact
		// (`zh-CN`) and prefix (`en-GB` → `en`) fallbacks.
		for (const tag of accept.split(",")) {
			const bare = tag.split(";")[0].trim();
			const resolved = resolveLocale(bare);
			if (resolved) return resolved;
		}
	}

	return DEFAULT_LOCALE;
}


/**
 * Server-side counterpart to `useT`. Awaits the requested namespaces (plus
 * fallback chain) and returns a bound `Formatter` for the current server
 * locale — safe to call from `generateMetadata`, RSC layouts, and API
 * routes where React context isn't available.
 *
 * We always merge in `CRITICAL_NAMESPACES` so `common.*` lookups work
 * without every caller re-passing the base list.
 */
export async function getServerFormatter(
	namespaces: readonly Namespace[] = [],
): Promise<Formatter> {
	const locale = await getServerLocale();
	const merged = new Set<Namespace>([...CRITICAL_NAMESPACES, ...namespaces]);
	const bundles = await loadLocaleWithFallback(
		locale,
		Array.from(merged),
		FALLBACK_CHAIN[locale],
	);
	return createFormatter(locale, bundles);
}
