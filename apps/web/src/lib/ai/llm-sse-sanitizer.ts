/**
 * OpenAI-compatible SSE stream sanitizer, applied at the host LLM transport
 * boundary (llm-backend custom fetch).
 *
 * Why: some OpenAI-compatible upstreams (observed: gpt-5.6-luna) emit
 * degenerate placeholder tool_call deltas in stream chunks:
 *
 *   {"id":"","type":"","index":0,"function":{"name":"","arguments":"{}"}}
 *
 * The Vercel AI SDK's OpenAI provider validates each chunk with a Zod union
 * that requires `type` to be the literal "function" (or the entry to be an
 * error object). An explicit empty-string `type` fails validation and kills
 * the whole stream. Neither shape belongs to the OpenAI streaming protocol,
 * so the sanitizer handles them before the SDK sees the stream:
 *
 * - `type === ""` with no identity (empty/absent id and name) and no real
 *   argument fragment (empty or "{}")  →  drop the entry. It carries no
 *   information; dropping cannot change the accumulated tool call.
 * - `type === ""` but the entry carries an id, a name, or a real argument
 *   fragment  →  repair `type` to "function". Dropping would lose data.
 * - Entries with `type` absent (continuation deltas) or "function"  →
 *   untouched; both are protocol-legal.
 *
 * Reasoning passthrough: deltas carrying `reasoning_content` (DeepSeek-style)
 * or `reasoning` (OpenRouter-style) are stripped by the provider schema,
 * silently discarding the model's thinking and leaving empty assistant
 * bubbles. The sanitizer wraps them into `content` as `<think>…</think>`
 * fragments, which the chat UI renders as a collapsible thinking block.
 *
 * Non-data SSE lines, unparseable payloads, `[DONE]`, and non-event-stream
 * responses pass through unchanged.
 */

function sanitizeChunk(
	event: unknown,
	openReasoningChoices: Set<number>,
): boolean {
	if (
		typeof event !== "object" ||
		event === null ||
		!("choices" in event) ||
		!Array.isArray(event.choices)
	) {
		return false;
	}

	let changed = false;
	for (const choice of event.choices) {
		if (typeof choice !== "object" || choice === null || !("delta" in choice)) {
			continue;
		}
		const choiceRecord = choice as {
			index?: unknown;
			delta: Record<string, unknown> | null;
			finish_reason?: unknown;
		};
		const { delta } = choiceRecord;
		if (typeof delta !== "object" || delta === null) continue;
		const choiceIndex =
			typeof choiceRecord.index === "number" ? choiceRecord.index : 0;

		let hasKeptToolCalls = false;
		if (
			"tool_calls" in delta &&
			Array.isArray(delta.tool_calls) &&
			delta.tool_calls.length > 0
		) {
			const toolCalls: unknown[] = delta.tool_calls;
			const kept: unknown[] = [];
			for (const entry of toolCalls) {
				if (typeof entry !== "object" || entry === null) {
					kept.push(entry);
					continue;
				}
				const typed = entry as { type?: unknown };
				if (typed.type !== "") {
					// Absent type (continuation delta) or a valid "function": legal.
					kept.push(entry);
					continue;
				}
				// Empty-string type: read identity fields via guards.
				let fn: { name?: unknown; arguments?: unknown } | null = null;
				if ("function" in entry) {
					const raw = entry.function;
					if (typeof raw === "object" && raw !== null) fn = raw;
				}
				const args = typeof fn?.arguments === "string" ? fn.arguments : "";
				const id =
					"id" in entry && typeof entry.id === "string" ? entry.id : "";
				const name = typeof fn?.name === "string" ? fn.name : "";
				if (id !== "" || name !== "" || (args !== "" && args !== "{}")) {
					// Malformed but informative: keep the data, fix the tag.
					typed.type = "function";
					kept.push(entry);
				}
				// else: degenerate placeholder — drop.
				changed = true;
			}

			if (kept.length !== toolCalls.length) {
				if (kept.length === 0) delete delta.tool_calls;
				else delta.tool_calls = kept;
			}
			hasKeptToolCalls = kept.length > 0;
		}

		// Reasoning passthrough: DeepSeek-style `reasoning_content` and
		// OpenRouter-style `reasoning` deltas are stripped by the provider's
		// Zod schema, silently losing the model's thinking. Wrap consecutive
		// reasoning deltas into a single <think>…</think> block and close it as
		// soon as answer content, tool calls, or finish_reason arrives so the
		// visible answer is never swallowed into an unclosed thinking block.
		const rawReasoning =
			typeof delta.reasoning_content === "string"
				? delta.reasoning_content
				: typeof delta.reasoning === "string"
					? delta.reasoning
					: "";
		const hasStringReasoningField =
			typeof delta.reasoning_content === "string" ||
			typeof delta.reasoning === "string";
		const existingContent =
			typeof delta.content === "string" ? delta.content : "";
		const hasFinishReason =
			choiceRecord.finish_reason !== null &&
			choiceRecord.finish_reason !== undefined;

		if (rawReasoning.length > 0) {
			const openPrefix = openReasoningChoices.has(choiceIndex) ? "" : "<think>";
			delete delta.reasoning_content;
			delete delta.reasoning;
			if (existingContent.length > 0) {
				delta.content = `${openPrefix}${rawReasoning}</think>${existingContent}`;
				openReasoningChoices.delete(choiceIndex);
			} else if (hasKeptToolCalls || hasFinishReason) {
				delta.content = `${openPrefix}${rawReasoning}</think>`;
				openReasoningChoices.delete(choiceIndex);
			} else {
				delta.content = `${openPrefix}${rawReasoning}`;
				openReasoningChoices.add(choiceIndex);
			}
			changed = true;
		} else {
			if (hasStringReasoningField) {
				delete delta.reasoning_content;
				delete delta.reasoning;
				changed = true;
			}
			if (
				openReasoningChoices.has(choiceIndex) &&
				(existingContent.length > 0 || hasKeptToolCalls || hasFinishReason)
			) {
				delete delta.reasoning_content;
				delete delta.reasoning;
				delta.content = `</think>${existingContent}`;
				openReasoningChoices.delete(choiceIndex);
				changed = true;
			}
		}
	}
	return changed;
}

function buildClosingThinkChunks(
	openReasoningChoices: Set<number>,
	cr = "",
): string {
	if (openReasoningChoices.size === 0) return "";
	const chunks: string[] = [];
	for (const index of openReasoningChoices) {
		const payload = JSON.stringify({
			choices: [{ index, delta: { content: "</think>" }, finish_reason: null }],
		});
		chunks.push(`data: ${payload}${cr}\n\n`);
	}
	openReasoningChoices.clear();
	return chunks.join("");
}

function sanitizeSSELine(
	line: string,
	openReasoningChoices: Set<number>,
): string {
	// Tolerate CRLF framing: preserve the carriage return on passthrough.
	const cr = line.endsWith("\r") ? "\r" : "";
	const base = cr ? line.slice(0, -1) : line;
	if (!base.startsWith("data:")) return `${line}\n`;

	const payload = base.slice("data:".length).trimStart();
	if (payload === "") return `${line}\n`;
	if (payload === "[DONE]") {
		const closing = buildClosingThinkChunks(openReasoningChoices, cr);
		return `${closing}${line}\n`;
	}

	let event: unknown;
	try {
		event = JSON.parse(payload);
	} catch {
		return `${line}\n`;
	}
	if (!sanitizeChunk(event, openReasoningChoices)) return `${line}\n`;
	return `data: ${JSON.stringify(event)}${cr}\n`;
}

function sanitizeOpenAISSEStream(
	body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	const openReasoningChoices = new Set<number>();
	let buffer = "";
	let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

	return new ReadableStream<Uint8Array>({
		async start(controller) {
			reader = body.getReader();
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
					let newlineIndex = buffer.indexOf("\n");
					while (newlineIndex >= 0) {
						const line = buffer.slice(0, newlineIndex);
						buffer = buffer.slice(newlineIndex + 1);
						controller.enqueue(
							encoder.encode(sanitizeSSELine(line, openReasoningChoices)),
						);
						newlineIndex = buffer.indexOf("\n");
					}
				}
				if (buffer.length > 0) {
					controller.enqueue(
						encoder.encode(sanitizeSSELine(buffer, openReasoningChoices)),
					);
				}
				const trailingClose = buildClosingThinkChunks(openReasoningChoices);
				if (trailingClose) {
					controller.enqueue(encoder.encode(trailingClose));
				}
				controller.close();
			} catch (cause) {
				controller.error(cause);
			}
		},
		cancel(reason) {
			// Propagate consumer abort to the upstream reader.
			return reader ? reader.cancel(reason) : Promise.resolve();
		},
	});
}

/**
 * Wraps a fetch implementation so OpenAI-compatible SSE responses are
 * sanitized before the Vercel AI SDK parses them. Non-stream responses and
 * non-event-stream content types pass through untouched.
 */
export function createSSEToolCallSanitizingFetch(
	inner: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof globalThis.fetch {
	const wrapped = async (
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> => {
		const response = await inner(input, init);
		if (!response.body) return response;
		const contentType = response.headers.get("content-type") ?? "";
		if (!contentType.includes("text/event-stream")) return response;
		return new Response(sanitizeOpenAISSEStream(response.body), {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	};
	// FetchFunction = typeof globalThis.fetch, augmented by @types/bun with a
	// Bun-only `preconnect` member absent from browser runtimes. The SDK only
	// invokes the function; the member is never touched.
	return wrapped as unknown as typeof globalThis.fetch;
}
