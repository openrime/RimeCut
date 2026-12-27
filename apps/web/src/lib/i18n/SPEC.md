---
id: web-i18n
type: submodule-design
status: draft
title: Language Pack Loading and Plugin Translation Merging
parent: web-app
---

# Language Bundle Loading and Plugin Translation Merging (Draft)

## Responsibilities and Interfaces
This layer provides shared Web/Tauri locale resolution, ICU formatting, bundle loading, and client translation state; it does not own project documents or server databases.
The public entry [index.ts](index.ts) exports config, formatter, loader, and React APIs; server code imports separately from [server.ts](server.ts).
`Formatter` provides `locale`, `has(key)`, and `format(key, values?)`; `MessageBag` is a flat mapping from dotted paths to strings.
The React interfaces are `I18nProvider`, `useT`, `useLocale`, `useLocalePreference`, `useSetLocale`, `useEnsureNamespace`, `getT`, and `mergeExternalBundles`.
`detectBrowserLocale`/`readStoredLocalePreference`/`readStoredLocale` handle client detection; `I18nBootstrap` accepts optional `ssrLocale`/`ssrLocalePreference`/`ssrBundles`.

## Locales, Fallbacks, and Namespaces
[config.ts](config.ts) supports en, zh-CN, zh-TW, ja, es, de, fr, it, and nl, defaulting to en as the fallback concrete `Locale`; labels use language autonyms. It also defines `LocalePreference` (`"system"` | `Locale`, defaulting to `"system"` via `DEFAULT_LOCALE_PREFERENCE`) together with `isSupportedLocalePreference`, `resolveLocalePreference`, and `resolveInitialClientLocalePreference`.
`resolveLocale` first matches exactly ignoring case, then matches the primary language; Chinese Hant/TW/HK/MO maps to zh-TW, other Chinese to zh-CN.
[formatter.ts](formatter.ts) searches current locale → `FALLBACK_CHAIN` → en with deduplication, using only supplied bags rather than loading them.
zh-TW falls back to zh-CN then en; other non-English locales fall back to en; if all lack the key, the original key is returned.
All seven current `Namespace` values are in `CRITICAL_NAMESPACES`: common, landing, projects, editor, editor.dialogs, editor.panels, editor.params.
[loader.ts](loader.ts) statically enumerates JSON imports for every locale/namespace; adding a locale requires updating types, labels, resources, and the import table together.
`flatten(json, namespace)` adds the namespace prefix, recursively flattens objects, and skips `_meta` and non-string leaves.
`useT(ns)` prefixes relative keys; keys beginning with `${ns}.`, `plugin.`, or `provider.` pass through unchanged so plugin- and provider-owned namespaces never accumulate a caller namespace prefix on missing-key fallback.
`useT` itself does not load bundles; `useEnsureNamespace()` returns an explicit loading function, although all current namespaces are critical.

## Caching, Dynamic Loading, and Failure
`loadBundle` caches an internal Promise by `(locale, namespace)`, sharing loading/flattening work; it does not promise reference identity of async return values.
The cache has no invalidation or failure eviction; a rejected dynamic import remains cached and subsequent calls do not retry automatically.
`loadLocaleWithFallback` loads the requested locale, caller-supplied fallbacks, and namespaces in parallel, then merges by locale; it does not add the fallback chain itself.
Any load failure rejects the whole operation; `ensureNamespace` likewise merges only after all locales succeed, without a partial-success state.
The ICU compilation cache belongs to each formatter's locale bag/key; changes to Provider locale or bundles rebuild the formatter, rather than using a permanent global compilation cache.
The missing-key warning set is module-level and deduplicated by key, logging only outside production; ICU compilation/formatting exceptions also log only outside production and return the key.
Non-string formatting results use `String(result ?? key)`; no separate public rich-content interface is implemented.

## Client State, Plugins, and Storage Boundaries

The Provider in [react.tsx](react.tsx) initializes both concrete `locale` and `localePreference` (`"system"` or explicit `Locale`) from initial props, synchronizes asynchronous bootstrap prop updates until the user performs an explicit switch (merging bundles per locale so plugin translations survive), publishes the imperative formatter/merge callback, and updates `documentElement.lang` to the concrete `locale`.
While `localePreference === "system"`, the Provider listens to `window` `languagechange` events, preloads the newly detected browser/OS locale's critical bundles and fallbacks, and switches the effective `locale` without rewriting persisted `"system"` storage; explicit locale selections ignore `languagechange`.
`setLocale` accepts a `LocalePreference`, resolves `"system"` against `detectBrowserLocale()`, skips only when both preference and effective locale are already active, loads critical bundles when the effective locale changes, merges by locale, updates state (guarding against superseded concurrent switches), and persists the chosen preference (`"system"` or concrete `Locale`); load failure rejects outward without mutating state or persistence.
A successful switch attempts to write the `rimecut-locale` localStorage string (`"system"` or concrete `Locale`) and a one-year cookie with path=/ and SameSite=Lax; storage exceptions in the same try are nonfatal.
`readStoredLocalePreference` prefers a valid cookie (`"system"` or supported `Locale`), then localStorage (raw value or legacy JSON snapshot), catching malformed cookie URI encodings; `readStoredLocale` delegates to it and returns `null` for `"system"` or absent/invalid values.
Without a Provider, hooks return the default locale (`"en"`)/default preference (`"system"`)/original key/no-op; `getT()` reads the module singleton on every call, does not subscribe to React updates, and is not for request-scoped SSR.
The [plugin registry](../plugins/registry.ts) prefixes registered modules' `i18n.messages[locale]` with `bundle.namespace`; later traversal overwrites identical keys.
The [plugin loader](../plugins/loader.ts) collects nine locales after registration and calls `mergeExternalBundles`; the Provider shallow-merges by locale, with new identical keys overwriting old values.
Without a published callback, merging is a no-op; locale switches retain plugin keys, but there is no translation unload/hot-reload protocol, and Provider cleanup does not clear the merge callback.
The shared [language submenu](../../components/editor/language-sub-menu.tsx) used by [editor-header.tsx](../../components/editor/editor-header.tsx) and [mobile-header.tsx](../../components/editor/mobile/mobile-header.tsx) presents localized `"Follow system"` (`language.follow_system`) separated above the nine language autonyms, binds its radio selection to `useLocalePreference()`, and calls both the Provider setter and preferences store setter.
`LOCALE_STORAGE_KEY` (`rimecut-locale`) stores only the raw `LocalePreference` string (`"system"` or concrete `Locale`) and matching cookie, while [preferences-store.ts](../../stores/preferences-store.ts) persists Zustand JSON (defaulting `locale` to `"system"`) under `PREFERENCES_STORAGE_KEY` (`rimecut-preferences`). Both `readStoredLocalePreference` and `preferences-store` transparently read legacy Zustand JSON snapshots previously written under `rimecut-locale` so existing sessions preserve both locale and provider/codec preferences without overwriting one another.

## Server and Startup Paths

`getServerLocaleState` / `resolveServerLocaleFromRequest` reads the `rimecut-locale` cookie (`"system"` or explicit `Locale`); when absent, invalid, or `"system"`, `localePreference` is `"system"` and effective `locale` resolves from the first supported tag in `Accept-Language` order (defaulting to `en`). `getServerLocale` returns that effective concrete `Locale`.
`getServerFormatter(namespaces?)` merges critical and requested namespaces, loads fallbacks, and returns an independent formatter; it neither uses the client singleton nor automatically injects plugin translations.
The [Web root layout](../../app/layout.tsx) reads `getServerLocaleState()`, sets `html lang`, and passes `ssrLocale`, `ssrLocalePreference`, and preloaded bundles to `I18nBootstrap`; the home and projects layouts use server formatters for metadata.
On its first effect, [bootstrap-client.tsx](bootstrap-client.tsx) resolves `preference = readStoredLocalePreference() ?? storeLocale` (defaulting to `"system"`), resolves the concrete locale via `detectBrowserLocale()` when `preference === "system"`, loads missing bundles when needed, syncs the store to `preference` (never overwriting `"system"` with a concrete locale), and updates the Provider.
The [Tauri entry](../../../../tauri/src/App.tsx), without SSR bundles, initially hides children and mounts the Provider only after loading succeeds; startup loading has no catch and may remain hidden on failure.
The SSR path mounts the Provider immediately; when client storage or browser language differs from SSR, `I18nBootstrap` updates `I18nProvider`'s bootstrap props and `I18nProvider` synchronizes them unless the user has already made an explicit locale change.

## Evidence and Open Scope

All config/formatter/loader/react/server/bootstrap/index source in this directory has been read, and the layout, shared language submenu, plugin, and storage call sites above checked.
[formatter.test.ts](__tests__/formatter.test.ts) covers flattening, namespace prefixes, `plugin.`/`provider.` passthrough, current locale, Chinese fallback, missing keys, and ICU plural.
[timeline-toolbar.test.ts](__tests__/timeline-toolbar.test.ts) checks tooltip/curve-reason keys in nine locales, freeze-frame fallback, and some exact Simplified Chinese text.
[locale-parity.test.ts](__tests__/locale-parity.test.ts) enforces 100% nine-locale key-set parity, non-empty strings, and `IntlMessageFormat` compilation across all seven critical namespaces and all public plugin/provider i18n bundles.
[locale-preference.test.tsx](__tests__/locale-preference.test.tsx) and [preferences-provider-selection.test.ts](../../stores/__tests__/preferences-provider-selection.test.ts) cover `"system"` preference validation, `Accept-Language`/cookie SSR resolution, `readStoredLocalePreference`/`readStoredLocale` storage precedence and legacy JSON compatibility, `LanguageMenuRadioGroup` checked-state rendering, and preferences-store `"system"` rehydration.
Live OS-level `languagechange` behavior across Tauri WebView implementations and import-failure retries remain separate target-host checks.
