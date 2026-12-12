import { describe, expect, test } from "bun:test";
import type { AgentLLMConfig, StreamChunk, ToolDefinition } from "rimeagent";
import { createNativeLLMBackend } from "../src/shims/native-llm-backend";

const encoder = new TextEncoder();
const messages = [{ role: "user" as const, content: "hello" }];
const event = (value: unknown) =>
	encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
const delta = (content: string) =>
	event({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const finish = event({
	choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
	usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
});

async function collect(stream: AsyncIterable<StreamChunk>) {
	const chunks: StreamChunk[] = [];
	for await (const chunk of stream) chunks.push(chunk);
	return chunks;
}

function config(baseUrl: string): AgentLLMConfig {
	return { baseUrl, apiKey: "test-key", model: "mock-model" };
}

describe("native LLM transport", () => {
	for (const provider of [
		"openai",
		"deepseek",
		"local",
		"custom",
		"anthropic",
		undefined,
	] as const) {
		test(`${provider ?? "default"} streams from a local HTTP provider before completion`, async () => {
			const { promise: release, resolve: complete } =
				Promise.withResolvers<void>();
			const server = Bun.serve({
				port: 0,
				async fetch(request) {
					expect(new URL(request.url).pathname).toBe("/v1/chat/completions");
					expect(request.headers.get("authorization")).toBe("Bearer test-key");
					const body = await request.json();
					expect(body.model).toBe("mock-model");
					return new Response(
						new ReadableStream({
							async start(controller) {
								controller.enqueue(delta("首段"));
								await release;
								controller.enqueue(delta("后续"));
								controller.enqueue(finish);
								controller.close();
							},
						}),
						{ headers: { "Content-Type": "text/event-stream" } },
					);
				},
			});
			try {
				const backend = createNativeLLMBackend(fetch);
				const stream = backend.streamChat(
					{ ...config(`${server.url}v1/`), provider, directMode: false },
					messages,
				);
				expect(await stream.next()).toMatchObject({
					value: { type: "content_delta", delta: "首段" },
				});
				complete();
				const rest = await collect(stream);
				expect(rest).toContainEqual({ type: "content_delta", delta: "后续" });
				expect(rest.at(-1)).toMatchObject({
					type: "done",
					usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
				});
			} finally {
				complete();
				await server.stop(true);
			}
		});
	}

	test("preserves tool calls through the streaming sanitizer", async () => {
		const tool: ToolDefinition = {
			type: "function",
			function: {
				name: "inspect",
				description: "Inspect a project",
				parameters: { type: "object", properties: {} },
			},
		};
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				const body = await request.json();
				expect(body.tools[0].function.name).toBe("inspect");
				return new Response(
					new Blob([
						event({
							choices: [
								{
									index: 0,
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "call-1",
												type: "function",
												function: { name: "inspect", arguments: "{" },
											},
										],
									},
									finish_reason: null,
								},
							],
						}),
						event({
							choices: [
								{
									index: 0,
									delta: {
										tool_calls: [
											{
												index: 0,
												function: { arguments: "}" },
											},
										],
									},
									finish_reason: null,
								},
							],
						}),
						event({
							choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
						}),
					]),
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			},
		});
		try {
			const chunks = await collect(
				createNativeLLMBackend(fetch).streamChat(
					config(`${server.url}v1`),
					messages,
					undefined,
					[tool],
				),
			);
			expect(chunks).toContainEqual({
				type: "tool_calls_complete",
				toolCalls: [
					{
						id: "call-1",
						type: "function",
						function: { name: "inspect", arguments: "{}" },
					},
				],
			});
			expect(chunks.at(-1)?.type).toBe("done");
		} finally {
			await server.stop(true);
		}
	});

	test("reports upstream HTTP errors without treating them as SSE", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				Response.json(
					{
						error: { message: "Invalid API key", type: "authentication_error" },
					},
					{ status: 401 },
				),
		});
		try {
			const chunks = await collect(
				createNativeLLMBackend(fetch).streamChat(
					config(`${server.url}v1`),
					messages,
				),
			);
			expect(chunks).toHaveLength(1);
			expect(chunks[0]).toMatchObject({
				type: "error",
				message: "Invalid API key",
				error: { category: "provider" },
			});
		} finally {
			await server.stop(true);
		}
	});

	test("cancels an active SSE request and reports cancellation", async () => {
		const controller = new AbortController();
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(
					new ReadableStream({
						start(stream) {
							stream.enqueue(delta("first"));
						},
					}),
					{ headers: { "Content-Type": "text/event-stream" } },
				),
		});
		try {
			const stream = createNativeLLMBackend(fetch).streamChat(
				config(`${server.url}v1`),
				messages,
				controller.signal,
			);
			expect((await stream.next()).value).toMatchObject({
				type: "content_delta",
				delta: "first",
			});
			controller.abort();
			expect(await collect(stream)).toMatchObject([
				{ type: "error", error: { category: "interrupted" } },
			]);
		} finally {
			await server.stop(true);
		}
	});

	test("uses Anthropic messages, auth and incremental events for the official endpoint", async () => {
		let requestedURL = "";
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				expect(request.headers.get("x-api-key")).toBe("test-key");
				const body = await request.json();
				expect(body.messages[0]).toMatchObject({ role: "user" });
				return new Response(
					[
						'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-1","type":"message","role":"assistant","model":"mock-model","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":3,"output_tokens":0}}}\n\n',
						'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
						'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello Anthropic"}}\n\n',
						'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
						'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n',
						'event: message_stop\ndata: {"type":"message_stop"}\n\n',
					].join(""),
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			},
		});
		try {
			const backend = createNativeLLMBackend((input, init) => {
				requestedURL = String(input);
				return fetch(server.url, init);
			});
			const chunks = await collect(
				backend.streamChat(
					{ ...config("https://api.anthropic.com/"), provider: "anthropic" },
					messages,
				),
			);
			expect(requestedURL).toBe("https://api.anthropic.com/v1/messages");
			expect(chunks).toContainEqual({
				type: "content_delta",
				delta: "Hello Anthropic",
			});
			expect(chunks.at(-1)).toMatchObject({
				type: "done",
				usage: { promptTokens: 3, completionTokens: 2 },
			});
		} finally {
			await server.stop(true);
		}
	});
});
