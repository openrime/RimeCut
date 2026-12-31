import { expect, test } from "bun:test";
import { POST } from "@/app/api/ai/chat/route";
import { writeImagePrompt } from "@/lib/genai/prompt-enhance";
import { useAISettingsStore } from "@/stores/ai-settings-store";

test("Web prompt enhancement uses the director override through the server proxy", async () => {
	const originalFetch = globalThis.fetch;
	const originalSettings = useAISettingsStore.getState();
	let proxyRequests = 0;
	let upstreamRequests = 0;
	const proxyFetch = Object.assign(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			if (input === "/api/ai/chat") {
				proxyRequests++;
				return POST(new Request("http://localhost/api/ai/chat", init));
			}
			upstreamRequests++;
			expect(new URL(input.toString()).pathname).toBe("/v1/chat/completions");
			expect(new Headers(init?.headers).get("authorization")).toBe(
				"Bearer role-key",
			);
			const body = JSON.parse(String(init?.body)) as {
				model: string;
				messages: Array<{ content: string }>;
			};
			expect(body.model).toBe("role-model");
			expect(body.messages.at(-1)?.content).toContain("a forest");
			return new Response(
				[
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "A misty forest" }, finish_reason: null }] })}\n\n`,
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
				].join(""),
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		},
		{ preconnect: originalFetch.preconnect },
	);
	globalThis.fetch = proxyFetch;

	try {
		useAISettingsStore.setState({
			llmProvider: "openai",
			llmBaseUrl: "https://unused.invalid/v1",
			llmApiKey: "unused-key",
			llmModel: "unused-model",
			roleOverrides: {
				director: {
					enabled: true,
					provider: "openai",
					baseUrl: "https://provider.invalid/v1",
					apiKey: "role-key",
					model: "role-model",
				},
			},
		});
		expect(await writeImagePrompt({ intent: "a forest" })).toBe(
			"A misty forest",
		);
		expect(proxyRequests).toBe(1);
		expect(upstreamRequests).toBe(1);
	} finally {
		globalThis.fetch = originalFetch;
		useAISettingsStore.setState(originalSettings);
	}
});
