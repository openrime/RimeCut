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
	test("assistant message carries toolCalls + commandCheckpoint; tool result attaches and records completed outcome", async () => {
		const { messages, turnOutcomes, activeProgress } =
			await consumeRunEventsForTest(events());
		const assistant = messages.find((m) => m.role === "assistant");
		expect(assistant).toBeDefined();
		// Undo button requires both:
		expect(assistant?.toolCalls?.[0]?.id).toBe("call-1");
		expect(assistant?.commandCheckpoint).toBeDefined();
		// Tool summary attaches to the owner message with its exact toolCallId:
		expect(assistant?.toolResults?.[0]).toMatchObject({
			toolCallId: "call-1",
			name: "split_element",
			success: true,
			undoable: true,
		});
		// Tool message present with the call id:
		const tool = messages.find((m) => m.role === "tool");
		expect(tool?.toolCallId).toBe("call-1");
		expect(assistant && turnOutcomes[assistant.id]).toEqual({
			kind: "completed",
			iterations: 1,
		});
		expect(activeProgress).toBeNull();
	});

	test("records max_iterations outcome distinctly from normal completion", async () => {
		async function* maxIterEvents(): AsyncGenerator<AgentRuntimeEvent> {
			yield {
				v: 2,
				runId: "run-max",
				seq: 1,
				ts: 1,
				type: "run_started",
				payload: { kind: "run_started", sessionId: "s" },
			} as AgentRuntimeEvent;
			yield {
				v: 2,
				runId: "run-max",
				seq: 2,
				ts: 2,
				type: "message_end",
				payload: { type: "message_end" },
			} as AgentRuntimeEvent;
			yield {
				v: 2,
				runId: "run-max",
				seq: 3,
				ts: 3,
				type: "run_completed",
				payload: {
					kind: "run_completed",
					reason: "max_iterations",
					iterations: 25,
				},
			} as AgentRuntimeEvent;
		}
		const { messages, turnOutcomes } = await consumeRunEventsForTest(
			maxIterEvents(),
		);
		const startId = messages[0]?.id ?? "";
		expect(turnOutcomes[startId]).toEqual({
			kind: "max_iterations",
			iterations: 25,
		});
	});

	test("records interrupted cause and surfaces run_failed error without duplication", async () => {
		async function* interruptedEvents(): AsyncGenerator<AgentRuntimeEvent> {
			yield {
				v: 2,
				runId: "run-int",
				seq: 1,
				ts: 1,
				type: "run_started",
				payload: { kind: "run_started", sessionId: "s" },
			} as AgentRuntimeEvent;
			yield {
				v: 2,
				runId: "run-int",
				seq: 2,
				ts: 2,
				type: "message_end",
				payload: { type: "message_end" },
			} as AgentRuntimeEvent;
			yield {
				v: 2,
				runId: "run-int",
				seq: 3,
				ts: 3,
				type: "run_interrupted",
				payload: { kind: "run_interrupted", cause: "provider" },
			} as AgentRuntimeEvent;
		}
		const interrupted = await consumeRunEventsForTest(interruptedEvents());
		expect(interrupted.unfinishedRunId).toBe("run-int");
		expect(interrupted.interruptedCause).toBe("provider");
		const interruptedStartId = interrupted.messages[0]?.id ?? "";
		expect(interrupted.turnOutcomes[interruptedStartId]).toEqual({
			kind: "interrupted",
			cause: "provider",
		});

		async function* failedEvents(): AsyncGenerator<AgentRuntimeEvent> {
			yield {
				v: 2,
				runId: "run-fail",
				seq: 1,
				ts: 1,
				type: "run_started",
				payload: { kind: "run_started", sessionId: "s" },
			} as AgentRuntimeEvent;
			yield {
				v: 2,
				runId: "run-fail",
				seq: 2,
				ts: 2,
				type: "error",
				payload: { type: "error", message: "Upstream 401" },
			} as AgentRuntimeEvent;
			yield {
				v: 2,
				runId: "run-fail",
				seq: 3,
				ts: 3,
				type: "run_failed",
				payload: {
					kind: "run_failed",
					error: {
						category: "provider",
						message: "Upstream 401",
						retryable: false,
					},
				},
			} as AgentRuntimeEvent;
		}
		const failed = await consumeRunEventsForTest(failedEvents());
		expect(failed.messages).toHaveLength(1);
		expect(failed.messages[0]?.isError).toBe(true);
		const failedStartId = failed.messages[0]?.id ?? "";
		expect(failed.turnOutcomes[failedStartId]).toEqual({
			kind: "failed",
			message: "Upstream 401",
		});
	});
});
