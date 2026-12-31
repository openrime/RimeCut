import type {
	WebSearchConfig,
	WebSearchRequest,
	WebSearchResponse,
} from "./web-search-client";

const WEB_SEARCH_PROXY_URL = "/api/ai/web-search";

/**
 * Browser/Next.js host transport for `web_search`.
 *
 * Routes search and reverse-geocoding calls through the same-origin Next.js
 * endpoint so third-party search providers without browser CORS headers work
 * identically to Tauri's native Rust HTTP shim (`apps/tauri/src/shims/web-search-host.ts`).
 */
export async function runHostWebSearch(
	request: WebSearchRequest,
	config: WebSearchConfig,
	signal?: AbortSignal,
): Promise<WebSearchResponse> {
	const response = await fetch(WEB_SEARCH_PROXY_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ request, config }),
		signal,
	});
	const payload = (await response.json().catch(() => null)) as
		| (WebSearchResponse & { error?: string })
		| null;
	if (!response.ok) {
		throw new Error(
			payload?.error || `Web search request failed (HTTP ${response.status}).`,
		);
	}
	if (!payload || !Array.isArray(payload.results)) {
		throw new Error("Invalid response from web search proxy.");
	}
	return payload;
}
