import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { resolveProvider } from "rimeagent";
import { VercelAIBackend } from "rimeagent/backends/vercel";
import { createSSEToolCallSanitizingFetch } from "../../../web/src/lib/ai/llm-sse-sanitizer";

type ChatFetch = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Promise<Response>;

/** Model construction only; rimeagent owns streaming, tools and cancellation. */
export function createNativeLLMBackend(nativeFetch: ChatFetch) {
	const sanitizedFetch = createSSEToolCallSanitizingFetch(nativeFetch);
	return new VercelAIBackend((config) => {
		const baseURL = config.baseUrl.replace(/\/+$/, "");
		// Preserve rimeagent's protocol selection: third-party Anthropic
		// proxies use the OpenAI-compatible protocol.
		if (
			resolveProvider(config) === "anthropic" &&
			new URL(baseURL).hostname === "api.anthropic.com"
		) {
			return createAnthropic({
				baseURL: baseURL.endsWith("/v1") ? baseURL : `${baseURL}/v1`,
				apiKey: config.apiKey,
				// Bun adds preconnect to typeof fetch; the SDK only calls fetch.
				fetch: nativeFetch as typeof globalThis.fetch,
			})(config.model);
		}
		return createOpenAI({
			baseURL,
			apiKey: config.apiKey,
			fetch: sanitizedFetch,
		}).chat(config.model);
	});
}
