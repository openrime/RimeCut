import IntlMessageFormat from "intl-messageformat";
import type { Locale } from "./config";
import { DEFAULT_LOCALE, FALLBACK_CHAIN } from "./config";

/**
 * Flat message bag — dot-path keys map to ICU template strings.
 *
 *   { "common.actions.save": "Save",
 *     "common.actions.cancel": "Cancel" }
 *
 * We flatten nested JSON at load time (see `loader.ts`) so lookups are O(1)
 * regardless of how deep the source file nests keys.
 */
export type MessageBag = Record<string, string>;

/**
 * A single locale's compiled state, cached by (locale, key). Compiled once,
 * reused forever — `IntlMessageFormat` parsing is the expensive step
 * (~200 μs per template on cold cache), formatting is cheap (~5 μs).
 */
interface CompiledBag {
	locale: Locale;
	bag: MessageBag;
	compiled: Map<string, IntlMessageFormat>;
}

export interface Formatter {
	locale: Locale;
	/** True if the key resolves in this locale or any fallback. */
	has(key: string): boolean;
	/**
	 * Format `key` with optional named values. Returns the resolved string,
	 * or the key itself when nothing matches — the latter is the visible
	 * signal in dev; production also `console.warn`s once per missing key.
	 *
	 * Callers wanting rich content (React nodes for `<link>`-style
	 * placeholders) should use `formatRich` from `react.tsx` instead.
	 */
	format(key: string, values?: Record<string, unknown>): string;
}

const warned = new Set<string>();

export function createFormatter(
	locale: Locale,
	bagByLocale: Partial<Record<Locale, MessageBag>>,
): Formatter {
	// Build the fallback chain of compiled bags exactly once per formatter.
	// Order: [locale, ...FALLBACK_CHAIN[locale], en (implicit if not covered)].
	const chain: CompiledBag[] = [];
	const seen = new Set<Locale>();
	const push = (loc: Locale) => {
		if (seen.has(loc)) return;
		seen.add(loc);
		const bag = bagByLocale[loc];
		if (!bag) return;
		chain.push({ locale: loc, bag, compiled: new Map() });
	};
	push(locale);
	for (const loc of FALLBACK_CHAIN[locale]) push(loc);
	push(DEFAULT_LOCALE);

	const lookup = (key: string): CompiledBag | null => {
		for (const bag of chain) {
			if (Object.hasOwn(bag.bag, key)) return bag;
		}
		return null;
	};

	const compile = (bag: CompiledBag, key: string): IntlMessageFormat => {
		let cached = bag.compiled.get(key);
		if (!cached) {
			cached = new IntlMessageFormat(bag.bag[key], bag.locale);
			bag.compiled.set(key, cached);
		}
		return cached;
	};

	return {
		locale,
		has(key) {
			return lookup(key) !== null;
		},
		format(key, values) {
			const bag = lookup(key);
			if (!bag) {
				if (!warned.has(key)) {
					warned.add(key);
					if (process.env.NODE_ENV !== "production") {
						console.warn(`[i18n] missing key: ${key} (locale=${locale})`);
					}
				}
				return key;
			}
			try {
				const result = compile(bag, key).format(values ?? {});
				// ICU can return string | string[] | (string | object)[] depending on
				// whether the template contains tag callbacks. Phase 1 only exposes
				// plain string via this API — if the result isn't a string, fall
				// back to key rather than paint garbage.
				return typeof result === "string" ? result : String(result ?? key);
			} catch (err) {
				if (process.env.NODE_ENV !== "production") {
					console.error(`[i18n] format failed for ${key}:`, err);
				}
				return key;
			}
		},
	};
}

/**
 * Flatten nested message JSON to dot-keyed strings.
 * `{ actions: { save: "Save" } }` → `{ "actions.save": "Save" }`.
 * Non-string leaves are ignored (e.g. a `_meta` header block).
 */
export function flatten(obj: Record<string, unknown>, prefix = ""): MessageBag {
	const out: MessageBag = {};
	for (const [k, v] of Object.entries(obj)) {
		if (k === "_meta") continue;
		const key = prefix ? `${prefix}.${k}` : k;
		if (typeof v === "string") {
			out[key] = v;
		} else if (v && typeof v === "object") {
			Object.assign(out, flatten(v as Record<string, unknown>, key));
		}
	}
	return out;
}

/** Resolve component-relative labels and registered plugin/provider message keys. */
export function formatScoped(
	formatter: Formatter,
	namespace: string,
	key: string,
	values?: Record<string, unknown>,
): string {
	const scoped = `${namespace}.${key}`;
	if (
		key.startsWith(`${namespace}.`) ||
		key.startsWith("plugin.") ||
		key.startsWith("provider.")
	) {
		return formatter.format(key, values);
	}
	if (formatter.has(scoped)) return formatter.format(scoped, values);
	return formatter.format(formatter.has(key) ? key : scoped, values);
}
