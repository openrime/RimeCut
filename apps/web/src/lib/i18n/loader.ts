import type { MessageBag } from "./formatter";
import { flatten } from "./formatter";
import type { Locale, Namespace } from "./config";

/**
 * Static import map — one entry per (locale, namespace). We enumerate
 * every pair explicitly so both Vite (Tauri) and Turbopack (web) can
 * code-split each locale's namespace into its own chunk; a dynamic
 * `import(\`./messages/${locale}/${ns}.json\`)` would defeat the splitter
 * and pull every JSON into the base bundle.
 *
 * When a namespace is added, mirror it across all 9 locales here; the
 * type of `MODULES` will complain about any missing pair.
 */
type BundleImporter = () => Promise<{ default: Record<string, unknown> }>;

const MODULES: Record<`${Locale}:${Namespace}`, BundleImporter> = {
	"en:common": () => import("./messages/en/common.json"),
	"zh-CN:common": () => import("./messages/zh-CN/common.json"),
	"zh-TW:common": () => import("./messages/zh-TW/common.json"),
	"ja:common": () => import("./messages/ja/common.json"),
	"es:common": () => import("./messages/es/common.json"),
	"de:common": () => import("./messages/de/common.json"),
	"fr:common": () => import("./messages/fr/common.json"),
	"it:common": () => import("./messages/it/common.json"),
	"nl:common": () => import("./messages/nl/common.json"),

	"en:landing": () => import("./messages/en/landing.json"),
	"zh-CN:landing": () => import("./messages/zh-CN/landing.json"),
	"zh-TW:landing": () => import("./messages/zh-TW/landing.json"),
	"ja:landing": () => import("./messages/ja/landing.json"),
	"es:landing": () => import("./messages/es/landing.json"),
	"de:landing": () => import("./messages/de/landing.json"),
	"fr:landing": () => import("./messages/fr/landing.json"),
	"it:landing": () => import("./messages/it/landing.json"),
	"nl:landing": () => import("./messages/nl/landing.json"),

	"en:projects": () => import("./messages/en/projects.json"),
	"zh-CN:projects": () => import("./messages/zh-CN/projects.json"),
	"zh-TW:projects": () => import("./messages/zh-TW/projects.json"),
	"ja:projects": () => import("./messages/ja/projects.json"),
	"es:projects": () => import("./messages/es/projects.json"),
	"de:projects": () => import("./messages/de/projects.json"),
	"fr:projects": () => import("./messages/fr/projects.json"),
	"it:projects": () => import("./messages/it/projects.json"),
	"nl:projects": () => import("./messages/nl/projects.json"),

	"en:editor": () => import("./messages/en/editor.json"),
	"zh-CN:editor": () => import("./messages/zh-CN/editor.json"),
	"zh-TW:editor": () => import("./messages/zh-TW/editor.json"),
	"ja:editor": () => import("./messages/ja/editor.json"),
	"es:editor": () => import("./messages/es/editor.json"),
	"de:editor": () => import("./messages/de/editor.json"),
	"fr:editor": () => import("./messages/fr/editor.json"),
	"it:editor": () => import("./messages/it/editor.json"),
	"nl:editor": () => import("./messages/nl/editor.json"),

	"en:editor.dialogs": () => import("./messages/en/editor.dialogs.json"),
	"zh-CN:editor.dialogs": () => import("./messages/zh-CN/editor.dialogs.json"),
	"zh-TW:editor.dialogs": () => import("./messages/zh-TW/editor.dialogs.json"),
	"ja:editor.dialogs": () => import("./messages/ja/editor.dialogs.json"),
	"es:editor.dialogs": () => import("./messages/es/editor.dialogs.json"),
	"de:editor.dialogs": () => import("./messages/de/editor.dialogs.json"),
	"fr:editor.dialogs": () => import("./messages/fr/editor.dialogs.json"),
	"it:editor.dialogs": () => import("./messages/it/editor.dialogs.json"),
	"nl:editor.dialogs": () => import("./messages/nl/editor.dialogs.json"),

	"en:editor.panels": () => import("./messages/en/editor.panels.json"),
	"zh-CN:editor.panels": () => import("./messages/zh-CN/editor.panels.json"),
	"zh-TW:editor.panels": () => import("./messages/zh-TW/editor.panels.json"),
	"ja:editor.panels": () => import("./messages/ja/editor.panels.json"),
	"es:editor.panels": () => import("./messages/es/editor.panels.json"),
	"de:editor.panels": () => import("./messages/de/editor.panels.json"),
	"fr:editor.panels": () => import("./messages/fr/editor.panels.json"),
	"it:editor.panels": () => import("./messages/it/editor.panels.json"),
	"nl:editor.panels": () => import("./messages/nl/editor.panels.json"),

	"en:editor.params": () => import("./messages/en/editor.params.json"),
	"zh-CN:editor.params": () => import("./messages/zh-CN/editor.params.json"),
	"zh-TW:editor.params": () => import("./messages/zh-TW/editor.params.json"),
	"ja:editor.params": () => import("./messages/ja/editor.params.json"),
	"es:editor.params": () => import("./messages/es/editor.params.json"),
	"de:editor.params": () => import("./messages/de/editor.params.json"),
	"fr:editor.params": () => import("./messages/fr/editor.params.json"),
	"it:editor.params": () => import("./messages/it/editor.params.json"),
	"nl:editor.params": () => import("./messages/nl/editor.params.json"),
};

/**
 * Cache promises, not resolved bags. Two concurrent `loadBundle` calls for
 * the same (locale, ns) resolve to the identical Promise — no double fetch,
 * no double parse.
 */
const bundleCache = new Map<`${Locale}:${Namespace}`, Promise<MessageBag>>();

export async function loadBundle(
	locale: Locale,
	namespace: Namespace,
): Promise<MessageBag> {
	const key = `${locale}:${namespace}` as const;
	let promise = bundleCache.get(key);
	if (!promise) {
		const importer = MODULES[key];
		// Prefix with the namespace name so lookups like
		// `common.editor_header.exit_project` match the flattened keys,
		// even though the source JSON's structure is a bare
		// `{ editor_header: { exit_project: "…" } }` (no `common` root).
		promise = importer().then((mod) => flatten(mod.default, namespace));
		bundleCache.set(key, promise);
	}
	return promise;
}

/**
 * Load a locale's critical namespaces plus its fallback chain, so the
 * formatter has bag data ready for every entry in the chain.
 */
export async function loadLocaleWithFallback(
	locale: Locale,
	namespaces: readonly Namespace[],
	fallbacks: readonly Locale[],
): Promise<Partial<Record<Locale, MessageBag>>> {
	const locales = [locale, ...fallbacks];
	const entries = await Promise.all(
		locales.flatMap((loc) =>
			namespaces.map(async (ns) => [loc, await loadBundle(loc, ns)] as const),
		),
	);

	// Merge multiple namespaces for the same locale into one flat bag.
	const out: Partial<Record<Locale, MessageBag>> = {};
	for (const [loc, bag] of entries) {
		out[loc] = { ...(out[loc] ?? {}), ...bag };
	}
	return out;
}
