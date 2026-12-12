import { describe, expect, test } from "bun:test";
import {
	createAgentRuntime,
	InMemorySessionStore,
	InMemoryArtifactStore,
	InMemoryLedger,
	registerLLMBackendFor,
	type AgentRuntime,
	type LLMBackend,
	type AgentLLMConfig,
	type OpenAIMessage,
	type StreamChunk,
	type ToolDefinition,
} from "rimeagent";

/**
 * Contract: an interrupted rimeagent run (abort/crash → run_interrupted, NOT
 * terminal) blocks new runs with "Session has an unfinished run". The host
 * heals via resume(runId); an explicit session-epoch bump abandons the run.
 * These tests exercise the real runtime so the recovery contract can't drift.
 */

interface TestStores {
	sessionStore: InMemorySessionStore;
	artifactStore: InMemoryArtifactStore;
	ledger: InMemoryLedger;
}

let streamCall = 0;
const backend: LLMBackend = {
	type: "test-fake",
	async *streamChat(
		_config: AgentLLMConfig,
		_messages: OpenAIMessage[],
		signal?: AbortSignal,
		_tools?: ToolDefinition[],
	): AsyncGenerator<StreamChunk> {
		streamCall++;
		if (streamCall === 1) {
			// Slow stream so the abort lands mid-generation. The rejection is
			// driven by the runtime's abort signal (a real event), not a timer.
			yield { type: "content_delta", delta: "partial " };
			const { promise, reject } = Promise.withResolvers<void>();
			if (signal?.aborted) {
				reject(new DOMException("aborted", "AbortError"));
			} else {
				signal?.addEventListener("abort", () =>
					reject(new DOMException("aborted", "AbortError")),
				);
			}
			await promise;
			return;
		}
		yield { type: "content_delta", delta: "all done" };
		yield { type: "done" };
	},
};
const RECOVERY_TEST_BASE_URL = "http://agent-run-recovery.invalid";
registerLLMBackendFor(
	(config) => config.baseUrl === RECOVERY_TEST_BASE_URL,
	backend,
);

function makeStores(): TestStores {
	return {
		sessionStore: new InMemorySessionStore(),
		artifactStore: new InMemoryArtifactStore(),
		ledger: new InMemoryLedger(),
	};
}

function makeRuntime(stores: TestStores, sessionId: string): AgentRuntime {
	return createAgentRuntime({
		sessionId,
		sessionStore: stores.sessionStore,
		artifactStore: stores.artifactStore,
		ledger: stores.ledger,
		llmConfig: {
			baseUrl: RECOVERY_TEST_BASE_URL,
			apiKey: "k",
			model: "m",
			provider: "openai",
		},
		expertRoleId: "editing",
		tools: [],
	});
}

async function abortMidRun(runtime: AgentRuntime): Promise<string> {
	const ac = new AbortController();
	let runId = "";
	for await (const event of runtime.run("hello", ac.signal)) {
		if (event.type === "run_started") runId = event.runId;
		if (event.type === "text_delta") ac.abort();
	}
	return runId;
}

describe("rimeagent interrupted-run contract", () => {
	test("abort mid-run leaves run_interrupted and blocks new runs", async () => {
		const stores = makeStores();
		const runId = await abortMidRun(makeRuntime(stores, "s1"));
		expect(runId).not.toBe("");

		let rejected = "";
		try {
			for await (const _e of makeRuntime(stores, "s1").run("next")) {
				// drain
			}
		} catch (err) {
			rejected = String((err as { message?: string }).message ?? "");
		}
		expect(rejected).toContain("unfinished run");
	});

	test("resume(runId) heals the session and accepts a new run", async () => {
		const stores = makeStores();
		const runId = await abortMidRun(makeRuntime(stores, "s2"));

		const healing = makeRuntime(stores, "s2");
		const events: string[] = [];
		for await (const event of healing.resume(runId)) {
			events.push(event.type);
		}
		expect(events).toContain("run_completed");

		let ok = false;
		for await (const event of makeRuntime(stores, "s2").run("next")) {
			if (event.type === "run_completed") ok = true;
		}
		expect(ok).toBe(true);
	});

	test("session-epoch bump abandons the interrupted run (discard)", async () => {
		const stores = makeStores();
		await abortMidRun(makeRuntime(stores, "base"));

		// Same stores, different sessionId — mirrors the epoch discard path.
		let ok = false;
		for await (const event of makeRuntime(stores, "base#e1").run("fresh")) {
			if (event.type === "run_completed") ok = true;
		}
		expect(ok).toBe(true);
	});
});
