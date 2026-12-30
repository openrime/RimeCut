import { describe, expect, test } from "bun:test";
import { createOpenAI } from "@ai-sdk/openai";
import { streamText, tool } from "ai";
import { z } from "zod";
import { createSSEToolCallSanitizingFetch } from "@/lib/ai/llm-sse-sanitizer";

/**
 * Regression: gpt-5.6-luna emits degenerate placeholder tool_call deltas
 * ({"id":"","type":"","function":{"name":"","arguments":"{}"}}). The Vercel
 * AI SDK's openaiChatChunkSchema requires `type` to be the literal
 * "function" (Zod), so the raw chunk fails chunk validation and surfaces as
 * a stream error ("Type validation failed: …"), killing the assistant turn.
 * The sanitizer runs at the host fetch boundary, before the SDK parses SSE.
 */

const DEGENERATE_CHUNK = JSON.stringify({
	id: "chatcmpl",
	object: "chat.completion.chunk",
	created: 1791807715053,
	model: "gpt-5.6-luna",
	system_fingerprint: "",
	choices: [
		{
			index: 0,
			delta: {
				content: "",
				tool_calls: [
					{
						id: "",
						type: "",
						index: 0,
						function: { name: "", arguments: "{}" },
					},
				],
			},
			logprobs: null,
			finish_reason: null,
		},
	],
});

const TEXT_CHUNK = JSON.stringify({
	id: "chatcmpl",
	object: "chat.completion.chunk",
	model: "gpt-5.6-luna",
	choices: [
		{
			index: 0,
			delta: { role: "assistant", content: "panorama clip 1 of 3" },
			finish_reason: null,
		},
	],
});

const FINISH_CHUNK = JSON.stringify({
	id: "chatcmpl",
	object: "chat.completion.chunk",
	choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
});

/** DeepSeek-style reasoning stream that the provider schema would strip. */
const REASONING_LINES = [
	`data: ${JSON.stringify({
		id: "chatcmpl",
		object: "chat.completion.chunk",
		choices: [
			{
				index: 0,
				delta: { reasoning_content: "the user wants a panorama" },
				finish_reason: null,
			},
		],
	})}`,
	`data: ${JSON.stringify({
		id: "chatcmpl",
		object: "chat.completion.chunk",
		choices: [
			{
				index: 0,
				delta: { reasoning: " — call get_timeline first" },
				finish_reason: null,
			},
		],
	})}`,
	`data: ${JSON.stringify({
		id: "chatcmpl",
		object: "chat.completion.chunk",
		choices: [
			{
				index: 0,
				delta: { content: "Checking the timeline." },
				finish_reason: null,
			},
		],
	})}`,
	`data: ${FINISH_CHUNK}`,
	`data: [DONE]`,
];

/** Degenerate chunk followed by a normal text answer. */
const STREAM_LINES = [
	`data: ${DEGENERATE_CHUNK}`,
	`data: ${TEXT_CHUNK}`,
	`data: ${FINISH_CHUNK}`,
	`data: [DONE]`,
];

// Mock fetch: bun's global fetch type adds a `preconnect` member the mock
// lacks; bridge mirrors llm-backend.ts.
const upstream = (async () =>
	sseResponse(STREAM_LINES)) as unknown as typeof globalThis.fetch;
function sseResponse(lines: string[]) {
	// SSE events are separated by blank lines (event boundary per spec).
	return new Response(`${lines.join("\n\n")}\n\n`, {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}
async function bodyOf(fetchFn: typeof globalThis.fetch): Promise<string> {
	const res = await fetchFn("http://upstream.test", { method: "POST" });
	return res.text();
}

describe("llm SSE tool-call sanitizer (SSE transform)", () => {
	test("drops the degenerate entry and keeps the rest of the chunk", async () => {
		const text = await bodyOf(
			createSSEToolCallSanitizingFetch(async () =>
				sseResponse([`data: ${DEGENERATE_CHUNK}`]),
			),
		);
		const parsed = JSON.parse(text.replace(/^data: /, "").trim());
		expect(parsed.choices[0].delta.tool_calls).toBeUndefined();
		expect(parsed.choices[0].delta.content).toBe("");
	});

	test("repairs a data-carrying entry with empty type instead of dropping", async () => {
		const chunk = JSON.stringify({
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								id: "call-1",
								type: "",
								index: 0,
								function: { name: "get_timeline", arguments: "" },
							},
						],
					},
				},
			],
		});
		const text = await bodyOf(
			createSSEToolCallSanitizingFetch(async () =>
				sseResponse([`data: ${chunk}`]),
			),
		);
		const parsed = JSON.parse(text.replace(/^data: /, "").trim());
		const call = parsed.choices[0].delta.tool_calls[0];
		expect(call.type).toBe("function");
		expect(call.id).toBe("call-1");
		expect(call.function.name).toBe("get_timeline");
	});

	test("keeps argument-fragment entries with empty type by repairing", async () => {
		const chunk = JSON.stringify({
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								id: "",
								type: "",
								index: 0,
								function: { name: "", arguments: '{"elem' },
							},
						],
					},
				},
			],
		});
		const text = await bodyOf(
			createSSEToolCallSanitizingFetch(async () =>
				sseResponse([`data: ${chunk}`]),
			),
		);
		const parsed = JSON.parse(text.replace(/^data: /, "").trim());
		expect(parsed.choices[0].delta.tool_calls[0].type).toBe("function");
	});

	test("legal chunks pass through byte-for-byte", async () => {
		const lines = [
			`: keep-alive comment`,
			`data: ${JSON.stringify({
				id: "chatcmpl",
				object: "chat.completion.chunk",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									id: "call-2",
									type: "function",
									index: 0,
									function: { name: "seek", arguments: "{" },
								},
							],
						},
					},
				],
			})}`,
			// Continuation delta with no type field: protocol-legal.
			`data: ${JSON.stringify({
				id: "chatcmpl",
				object: "chat.completion.chunk",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [{ index: 0, function: { arguments: '"time":5}' } }],
						},
					},
				],
			})}`,
			`data: [DONE]`,
		];
		const text = await bodyOf(
			createSSEToolCallSanitizingFetch(async () => sseResponse(lines)),
		);
		expect(text).toBe(`${lines.join("\n\n")}\n\n`);
	});

	test("SSE events split across network chunks are line-buffered", async () => {
		const full = `${STREAM_LINES.join("\n\n")}\n\n`;
		const encoder = new TextEncoder();
		const mid = Math.floor(full.length / 3);
		const parts = [
			full.slice(0, mid),
			full.slice(mid, 2 * mid),
			full.slice(2 * mid),
		];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const p of parts) controller.enqueue(encoder.encode(p));
				controller.close();
			},
		});
		const text = await bodyOf(
			createSSEToolCallSanitizingFetch(
				async () =>
					new Response(stream, {
						headers: { "Content-Type": "text/event-stream" },
					}),
			),
		);
		const events = text
			.split("\n")
			.filter((l) => l.startsWith("data:"))
			.map((l) => l.slice(5).trim());
		expect(events.length).toBe(4);
		expect(events[3]).toBe("[DONE]");
		expect(JSON.parse(events[0]).choices[0].delta.tool_calls).toBeUndefined();
		expect(JSON.parse(events[1]).choices[0].delta.content).toBe(
			"panorama clip 1 of 3",
		);
	});

	test("non-event-stream responses pass through untouched", async () => {
		const body = JSON.stringify({ error: "rate limited" });
		const fetchFn = createSSEToolCallSanitizingFetch(
			async () =>
				new Response(body, {
					status: 429,
					headers: { "Content-Type": "application/json" },
				}),
		);
		const res = await fetchFn("http://upstream.test", { method: "POST" });
		expect(res.status).toBe(429);
		expect(await res.text()).toBe(body);
	});
});

describe("reasoning passthrough", () => {
	test("reasoning_content deltas wrap into a single closed <think>...</think> block before content", async () => {
		const fetchFn = createSSEToolCallSanitizingFetch(async () =>
			sseResponse(REASONING_LINES),
		);
		const res = await fetchFn("http://upstream.test", { method: "POST" });
		const events = (await res.text())
			.split("\n\n")
			.map((l) => l.trim())
			.filter((l) => l.startsWith("data:"))
			.filter((l) => !l.includes("[DONE]"))
			.map((l) => JSON.parse(l.slice(5).trim()));
		expect(events[0].choices[0].delta.content).toBe(
			"<think>the user wants a panorama",
		);
		expect(events[0].choices[0].delta.reasoning_content).toBeUndefined();
		// Continuation reasoning delta must NOT inject a second <think>.
		expect(events[1].choices[0].delta.content).toBe(
			" — call get_timeline first",
		);
		// Transition to visible content closes </think> ahead of the answer.
		expect(events[2].choices[0].delta.content).toBe(
			"</think>Checking the timeline.",
		);
	});

	test("closes <think> when reasoning ends directly into tool_calls or [DONE]", async () => {
		const toolCallAfterReasoning = [
			`data: ${JSON.stringify({
				choices: [
					{
						index: 0,
						delta: { reasoning_content: "inspect timeline first" },
						finish_reason: null,
					},
				],
			})}`,
			`data: ${JSON.stringify({
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									id: "call-1",
									type: "function",
									index: 0,
									function: { name: "get_timeline", arguments: "{}" },
								},
							],
						},
						finish_reason: null,
					},
				],
			})}`,
			`data: [DONE]`,
		];
		const text = await bodyOf(
			createSSEToolCallSanitizingFetch(async () =>
				sseResponse(toolCallAfterReasoning),
			),
		);
		const events = text
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
			.map((l) => JSON.parse(l.slice(5).trim()));
		expect(events[0].choices[0].delta.content).toBe(
			"<think>inspect timeline first",
		);
		expect(events[1].choices[0].delta.content).toBe("</think>");
		expect(events[1].choices[0].delta.tool_calls[0].function.name).toBe(
			"get_timeline",
		);

		const doneOnlyAfterReasoning = [
			`data: ${JSON.stringify({
				choices: [
					{
						index: 0,
						delta: { reasoning: "unfinished stream" },
						finish_reason: null,
					},
				],
			})}`,
			`data: [DONE]`,
		];
		const doneText = await bodyOf(
			createSSEToolCallSanitizingFetch(async () =>
				sseResponse(doneOnlyAfterReasoning),
			),
		);
		expect(doneText).toContain("<think>unfinished stream");
		expect(doneText).toContain("</think>");
	});

	test("SDK stream delivers closed reasoning block followed by intact answer body", async () => {
		const fetchFn = createSSEToolCallSanitizingFetch(async () =>
			sseResponse(REASONING_LINES),
		);
		const model = createOpenAI({
			baseURL: "http://upstream.test/v1",
			apiKey: "test",
			fetch: fetchFn,
		}).chat("gpt-5.6-luna");
		const result = streamText({ model, prompt: "plan it" });
		const text = await result.text;
		expect(text).toBe(
			"<think>the user wants a panorama — call get_timeline first</think>Checking the timeline.",
		);
	});
});

describe("SDK-level: sanitized stream passes @ai-sdk/openai chunk validation", () => {
	async function collectPartTypes(fetchFn: typeof globalThis.fetch) {
		const model = createOpenAI({
			baseURL: "http://upstream.test/v1",
			apiKey: "test",
			fetch: fetchFn,
		}).chat("gpt-5.6-luna");
		const result = streamText({
			model,
			prompt: "describe the pano-planet wrapper",
			tools: {
				get_timeline: tool({
					description: "get timeline",
					inputSchema: z.object({}),
				}),
			},
		});
		const partTypes: string[] = [];
		const textParts: string[] = [];
		for await (const part of result.fullStream) {
			partTypes.push(part.type);
			if (part.type === "text-delta") textParts.push(part.text);
			if (part.type === "error") partTypes.push("ERROR-PRESENT");
		}
		return { partTypes, textParts };
	}

	test("sanitized stream delivers the text and finishes without error", async () => {
		const { partTypes, textParts } = await collectPartTypes(
			createSSEToolCallSanitizingFetch(upstream),
		);
		expect(partTypes).not.toContain("ERROR-PRESENT");
		expect(partTypes).toContain("finish");
		expect(textParts.join("")).toBe("panorama clip 1 of 3");
	});
});
