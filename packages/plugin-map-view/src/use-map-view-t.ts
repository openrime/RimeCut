"use client";

import { useCallback, useContext } from "react";
import { PluginHostContext } from "@rimecut/api";
import enMessages from "./i18n/en.json";

const FALLBACK_MESSAGES: Record<string, string> = enMessages;
const NAMESPACE_PREFIX = "plugin.map-view.";

function formatFallback(key: string, values?: Record<string, unknown>): string {
	const localKey = key.startsWith(NAMESPACE_PREFIX)
		? key.slice(NAMESPACE_PREFIX.length)
		: key;
	const template = FALLBACK_MESSAGES[localKey];
	if (template === undefined) return key;
	if (!values) return template;
	return template.replace(/\{(\w+)\}/g, (match, name: string) =>
		Object.hasOwn(values, name) ? String(values[name]) : match,
	);
}

/**
 * Resolve `plugin.map-view.*` translation keys through `PluginHostContext`
 * when mounted inside the host property panel, falling back to the bundled
 * English catalog when rendered standalone in unit tests without a host
 * provider.
 */
export function useMapViewT(): (
	key: string,
	values?: Record<string, unknown>,
) => string {
	const host = useContext(PluginHostContext);
	return useCallback(
		(key: string, values?: Record<string, unknown>) =>
			host ? host.t(key, values) : formatFallback(key, values),
		[host],
	);
}
