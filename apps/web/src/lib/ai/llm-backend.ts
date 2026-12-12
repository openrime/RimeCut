import { createOpenAI } from "@ai-sdk/openai";
import type { AgentLLMConfig } from "rimeagent";
import { registerLLMBackendFor, shouldUseDirect } from "rimeagent";
import { VercelAIBackend } from "rimeagent/backends/vercel";
import { hostLLMBackend } from "@/lib/ai/llm-host";
import { createSSEToolCallSanitizingFetch } from "@/lib/ai/llm-sse-sanitizer";

/**
 * Same-origin chat proxy for Web, served by the Next.js route at
 * apps/web/src/app/api/ai/chat/route.ts. Tauri supplies a native backend
 * through llm-host in both development and packaged builds.
 */
const CHAT_PROXY_URL = "/api/ai/chat";

/** Shape the SDK serializes for a chat completion request. */
interface SDKChatRequestBody {
	messages: unknown[];
	tools?: unknown[];
}

/**
 * Transport that adapts the SDK's chat request to the /api/ai/chat envelope
 * (baseUrl/apiKey/model travel in the body; the proxy adds Authorization).
 * The URL the SDK built is intentionally ignored — only the body matters.
 */
function createProxyFetch(config: AgentLLMConfig) {
	const proxyFetch = async (
		_input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> => {
		const body = JSON.parse(String(init?.body ?? "{}")) as SDKChatRequestBody;
		return fetch(CHAT_PROXY_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			signal: init?.signal,
			body: JSON.stringify({
				baseUrl: config.baseUrl,
				apiKey: config.apiKey,
				model: config.model,
				provider: "openai",
				messages: body.messages,
				...(body.tools ? { tools: body.tools } : {}),
			}),
		});
	};
	// FetchFunction = typeof globalThis.fetch, augmented by @types/bun with a
	// Bun-only `preconnect` member that does not exist in browser runtimes.
	// The SDK invokes the function only; the member is never touched. The SSE
	// sanitizer cleans degenerate upstream tool_call deltas (empty-string
	// `type`) that would otherwise fail the provider's Zod validation.
	return createSSEToolCallSanitizingFetch(
		proxyFetch as unknown as typeof globalThis.fetch,
	) as unknown as typeof fetch;
}

const sanitizedDirectFetch = createSSEToolCallSanitizingFetch(globalThis.fetch);

/**
 * Host-side LLM transport registration for rimeagent.
 *
 * Tauri supplies a native backend for every Provider through llm-host.
 * On Web, OpenAI configs (agent chat, role overrides, and prompt enhancement)
 * use the Vercel AI SDK, retaining rimeagent's direct/proxy policy. Other Web
 * providers retain rimeagent's default backend. Callers must not choose the
 * transport themselves.
 *
 * Registration happens once at module load. `registerLLMBackendFor` throws
 * on a duplicate predicate, so callers must never register per message;
 * every rimeagent entry point imports this module for its side effect,
 * which guarantees registration before the first call in both hosts.
 */
registerLLMBackendFor(
	(config) => hostLLMBackend !== null || config.provider === "openai",
	hostLLMBackend ??
		new VercelAIBackend((config) => {
			const direct = shouldUseDirect(config);
			return createOpenAI({
				// Placeholder origin for proxy mode: the custom fetch below
				// discards this URL and posts to CHAT_PROXY_URL instead.
				baseURL: direct ? config.baseUrl : "http://rimecut-chat-proxy.invalid",
				apiKey: config.apiKey,
				fetch: direct ? sanitizedDirectFetch : createProxyFetch(config),
			}).chat(config.model);
		}),
);
