import { describe, expect, test } from "bun:test";
import type { AgentRuntimeEvent, ToolCall } from "rimeagent";
import { consumeRunEventsForTest } from "@/stores/agent-store";

/**
 * Contract: the runtime event → UI mirror must preserve what the undo button
 * and approval lookup key off — an assistant message with tool calls carries
 * `toolCalls` and a `commandCheckpoint`, and tool results attach to it as
 * `toolResults` summaries. Regression for the harness upgrade that silently
 * dropped both fields and made the undo button disappear.
 */

const CALL: ToolCall = {
	id: "call-1",
	type: "function",
	function: { name: "split_element", arguments: '{"elementId":"abc"}' },
};

async function* events(): AsyncGenerator<AgentRuntimeEvent> {
	yield {
		v: 2,
		runId: "run-1",
		seq: 1,
		ts: 1,
		type: "run_started",
		payload: { kind: "run_started", sessionId: "s" },
	} as AgentRuntimeEvent;
	yield {
		v: 2,
		runId: "run-1",
		seq: 2,
		ts: 2,
		type: "tool_calls_complete",
		payload: { type: "tool_calls_complete", toolCalls: [CALL] },
	} as AgentRuntimeEvent;
	yield {
		v: 2,
		runId: "run-1",
		seq: 3,
		ts: 3,
		type: "message_end",
		payload: { type: "message_end" },
	} as AgentRuntimeEvent;
	yield {
		v: 2,
		runId: "run-1",
		seq: 4,
		ts: 4,
		type: "tool_result",
		payload: {
			kind: "tool_result",
			toolCall: CALL,
			result: { success: true, message: "split", undoable: true },
		},
	} as AgentRuntimeEvent;
	yield {
		v: 2,
		runId: "run-1",
		seq: 5,
		ts: 5,
		type: "run_completed",
		payload: { kind: "run_completed", reason: "response", iterations: 1 },
	} as AgentRuntimeEvent;
}

describe("runtime event → UI mirror contract", () => {
	test("assistant message carries toolCalls + commandCheckpoint; tool result attaches", async () => {
		const { messages } = await consumeRunEventsForTest(events());
		const assistant = messages.find((m) => m.role === "assistant");
		expect(assistant).toBeDefined();
		// Undo button requires both:
		expect(assistant?.toolCalls?.[0]?.id).toBe("call-1");
		expect(assistant?.commandCheckpoint).toBeDefined();
		// Tool summary attaches to the owner message:
		expect(assistant?.toolResults?.[0]).toMatchObject({
			name: "split_element",
			success: true,
			undoable: true,
		});
		// Tool message present with the call id:
		const tool = messages.find((m) => m.role === "tool");
		expect(tool?.toolCallId).toBe("call-1");
	});
});
