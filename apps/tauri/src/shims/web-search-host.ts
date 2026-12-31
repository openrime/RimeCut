import { fetch } from "@tauri-apps/plugin-http";
import {
	executeWebSearch,
	type WebSearchConfig,
	type WebSearchRequest,
	type WebSearchResponse,
} from "../../../web/src/lib/ai/web-search-client";

/**
 * Tauri host transport for `web_search`.
 *
 * Uses `@tauri-apps/plugin-http` directly in both `tauri dev` and packaged
 * desktop/mobile builds so there is no Next.js/Vite server requirement and no
 * WebView CORS restriction.
 */
export async function runHostWebSearch(
	request: WebSearchRequest,
	config: WebSearchConfig,
	signal?: AbortSignal,
): Promise<WebSearchResponse> {
	return executeWebSearch(request, config, {
		fetchFn: fetch,
		signal,
	});
}
