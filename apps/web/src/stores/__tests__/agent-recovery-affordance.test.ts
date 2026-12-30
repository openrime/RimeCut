import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { useAgentStore } from "@/stores/agent-store";

/**
 * Recovery affordance contract: once an interrupted run is detected
 * (unfinishedRunId set), the continue/discard buttons must be usable —
 * the card is the escape hatch for a wedged session, so it can never be
 * gated off by transient status, and a failed resume must leave the card
 * (with Discard reachable) instead of hiding it.
 */

describe("agent recovery affordances", () => {
	test("cancel mid-run leaves idle + unfinishedRunId (buttons usable)", () => {
		useAgentStore.setState({
			status: "thinking",
			streamingContent: "",
			abortController: null,
			activeRunId: "run-1",
			unfinishedRunId: null,
			pendingApproval: null,
		});
		useAgentStore.getState().cancel();
		const s = useAgentStore.getState();
		expect(s.status).toBe("idle");
		expect(s.unfinishedRunId).toBe("run-1");
	});

	test("resume works even when a wedged stream left status non-idle", () => {
		// Wedged state: a previous stream never emitted a terminal event, so
		// status stuck at "thinking" with a live abortController.
		const wedgedController = new AbortController();
		useAgentStore.setState({
			status: "thinking",
			abortController: wedgedController,
			unfinishedRunId: "run-wedged",
			pendingApproval: null,
		});
		// Escape action must not be gated by status.
		void useAgentStore.getState().resumeUnfinishedRun();
		const s = useAgentStore.getState();
		expect(s.status).toBe("thinking"); // re-entered running state
		expect(s.unfinishedRunId).toBeNull(); // card hidden while resuming
		expect(wedgedController.signal.aborted).toBe(true); // wedged run killed
	});

	test("discard works even when status is non-idle", () => {
		const wedgedController = new AbortController();
		useAgentStore.setState({
			status: "streaming",
			abortController: wedgedController,
			unfinishedRunId: "run-wedged",
			sessionEpoch: 3,
		});
		useAgentStore.getState().discardUnfinishedRun();
		const s = useAgentStore.getState();
		expect(s.unfinishedRunId).toBeNull();
		expect(s.sessionEpoch).toBe(4);
		expect(s.status).toBe("idle");
		expect(wedgedController.signal.aborted).toBe(true);
	});
	test("discard clears the card and bumps the session epoch", () => {
		useAgentStore.setState({
			status: "idle",
			unfinishedRunId: "run-stuck",
			sessionEpoch: 0,
		});
		useAgentStore.getState().discardUnfinishedRun();
		const s = useAgentStore.getState();
		expect(s.unfinishedRunId).toBeNull();
		expect(s.sessionEpoch).toBe(1);
	});

	test("clearChat aborts active runs, clears messages, and starts a fresh session epoch", () => {
		const controller = new AbortController();
		useAgentStore.setState({
			messages: [{ id: "m1", role: "user", content: "old", createdAt: 1 }],
			streamingContent: "partial",
			status: "streaming",
			abortController: controller,
			activeRunId: "run-1",
			unfinishedRunId: "run-1",
			pendingApproval: { runId: "run-1", toolCallId: "tc-1" },
			recoveryError: null,
			sessionEpoch: 2,
		});
		useAgentStore.getState().clearChat();
		const s = useAgentStore.getState();
		expect(controller.signal.aborted).toBe(true);
		expect(s.messages).toEqual([]);
		expect(s.streamingContent).toBe("");
		expect(s.status).toBe("idle");
		expect(s.activeRunId).toBeNull();
		expect(s.unfinishedRunId).toBeNull();
		expect(s.pendingApproval).toBeNull();
		expect(s.sessionEpoch).toBe(3);
	});

	test("clearChat does not bypass recoveryError schema blocking", () => {
		useAgentStore.setState({
			messages: [{ id: "m1", role: "user", content: "keep", createdAt: 1 }],
			recoveryError: "Schema upgrade blocked",
			sessionEpoch: 5,
		});
		useAgentStore.getState().clearChat();
		const s = useAgentStore.getState();
		expect(s.messages).toHaveLength(1);
		expect(s.recoveryError).toBe("Schema upgrade blocked");
		expect(s.sessionEpoch).toBe(5);
	});

	test("clearMessages resets UI messages without bumping sessionEpoch", () => {
		useAgentStore.setState({
			messages: [{ id: "m1", role: "user", content: "old", createdAt: 1 }],
			streamingContent: "partial",
			sessionEpoch: 7,
		});
		useAgentStore.getState().clearMessages();
		const s = useAgentStore.getState();
		expect(s.messages).toEqual([]);
		expect(s.streamingContent).toBe("");
		expect(s.sessionEpoch).toBe(7);
	});

	test("clearChat during active streaming retires pending rAF flushes and delayed old-run events across an immediate new message", async () => {
		const storeUrl = new URL("../agent-store.ts", import.meta.url).href;
		const webRoot = fileURLToPath(new URL("../../..", import.meta.url));
		const child = Bun.spawn(
			[
				process.execPath,
				"--eval",
				`
import { mock } from "bun:test";
import assert from "node:assert/strict";

const rafQueue = new Map();
let nextRafId = 1;
globalThis.requestAnimationFrame = (cb) => {
	const id = nextRafId++;
	rafQueue.set(id, cb);
	return id;
};
globalThis.cancelAnimationFrame = (id) => {
	rafQueue.delete(id);
};
const flushAllRafs = () => {
	for (const [id, cb] of [...rafQueue.entries()]) {
		rafQueue.delete(id);
		cb(Date.now());
	}
};

mock.module("@/core", () => ({
	EditorCore: {
		getInstance: () => ({
			getHeadlessSession: () => ({
				describe: () => ({ projectId: "clear-active-proj" }),
			}),
			command: { historyLength: 0 },
			scenes: { forceNotify: () => {} },
			timeline: { forceNotify: () => {} },
		}),
	},
}));

const oldStreamEntered = Promise.withResolvers();
const releaseOldStream = Promise.withResolvers();
const newStreamEntered = Promise.withResolvers();
const releaseNewStream = Promise.withResolvers();
const createdSessions = [];

mock.module("@/lib/ai/agent-runtime", () => ({
	agentSessionIdForProject: (id) => "agent:" + id,
	getAgentStores: async () => ({ sessionStore: { load: async () => undefined } }),
	isHostToolUndoable: () => false,
	createProjectAgentRuntime: async (sessionId) => {
		createdSessions.push(sessionId);
		if (sessionId === "agent:clear-active-proj") {
			return {
				async *run(_content, _signal) {
					yield {
						v: 2,
						runId: "run-old",
						seq: 1,
						ts: 1,
						type: "run_started",
						payload: { kind: "run_started", sessionId },
					};
					yield {
						v: 2,
						runId: "run-old",
						seq: 2,
						ts: 2,
						type: "text_delta",
						payload: { type: "text_delta", content: "old partial" },
					};
					oldStreamEntered.resolve();
					await releaseOldStream.promise;
					// Delayed events emitted after clearChat + new run start:
					yield {
						v: 2,
						runId: "run-old",
						seq: 3,
						ts: 3,
						type: "text_delta",
						payload: { type: "text_delta", content: " stale tail" },
					};
					yield {
						v: 2,
						runId: "run-old",
						seq: 4,
						ts: 4,
						type: "run_interrupted",
						payload: { kind: "run_interrupted", cause: "interrupted" },
					};
				},
			};
		}
		return {
			async *run(_content, _signal) {
				yield {
					v: 2,
					runId: "run-new",
					seq: 1,
					ts: 10,
					type: "run_started",
					payload: { kind: "run_started", sessionId },
				};
				newStreamEntered.resolve();
				await releaseNewStream.promise;
				yield {
					v: 2,
					runId: "run-new",
					seq: 2,
					ts: 11,
					type: "text_delta",
					payload: { type: "text_delta", content: "fresh reply" },
				};
				yield {
					v: 2,
					runId: "run-new",
					seq: 3,
					ts: 12,
					type: "message_end",
					payload: { type: "message_end" },
				};
				yield {
					v: 2,
					runId: "run-new",
					seq: 4,
					ts: 13,
					type: "run_completed",
					payload: { kind: "run_completed", reason: "response", iterations: 1 },
				};
			},
		};
	},
}));

const { useAgentStore } = await import(${JSON.stringify(storeUrl)});

const oldSendPromise = useAgentStore.getState().sendMessage("old prompt");
await oldStreamEntered.promise;
// Pending rAF from old run's text_delta is queued right now:
assert.equal(rafQueue.size, 1);
const oldController = useAgentStore.getState().abortController;
assert.ok(oldController);

// User clicks Clear chat in AgentHeader while old run is active, then immediately sends a new message:
useAgentStore.getState().clearChat();
assert.equal(oldController.signal.aborted, true);
assert.equal(rafQueue.size, 0);
assert.equal(useAgentStore.getState().sessionEpoch, 1);

const newSendPromise = useAgentStore.getState().sendMessage("fresh prompt");
await newStreamEntered.promise;
const newController = useAgentStore.getState().abortController;
assert.ok(newController);
assert.notEqual(newController, oldController);
assert.equal(newController.signal.aborted, false);
assert.equal(useAgentStore.getState().activeRunId, "run-new");

// Release delayed old-run events and flush any rAFs while new run is still active:
releaseOldStream.resolve();
await oldSendPromise;
flushAllRafs();

const mid = useAgentStore.getState();
assert.equal(mid.unfinishedRunId, null);
assert.equal(mid.interruptedCause, null);
assert.equal(mid.status, "thinking");
assert.equal(mid.activeRunId, "run-new");
assert.equal(mid.abortController, newController);
assert.equal(mid.streamingContent, "");
assert.equal(mid.messages.length, 1);
assert.equal(mid.messages[0]?.content, "fresh prompt");

// Finish the new run cleanly:
releaseNewStream.resolve();
await newSendPromise;
const finalState = useAgentStore.getState();
assert.deepEqual(createdSessions, ["agent:clear-active-proj", "agent:clear-active-proj#e1"]);
assert.equal(finalState.status, "idle");
assert.equal(finalState.unfinishedRunId, null);
assert.equal(finalState.messages.length, 2);
assert.equal(finalState.messages[0]?.content, "fresh prompt");
assert.equal(finalState.messages[1]?.content, "fresh reply");
assert.deepEqual(finalState.turnOutcomes[finalState.messages[0].id], {
	kind: "completed",
	iterations: 1,
});
`,
			],
			{ stdout: "pipe", stderr: "pipe", cwd: webRoot },
		);
		const [exitCode, stderr] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
		]);
		if (exitCode !== 0) throw new Error(stderr);
		expect(exitCode).toBe(0);
	});

	test("clearChat while resumeUnfinishedRun or decideApproval awaits runtime setup blocks stale resume and protects new session", async () => {
		const storeUrl = new URL("../agent-store.ts", import.meta.url).href;
		const webRoot = fileURLToPath(new URL("../../..", import.meta.url));
		const child = Bun.spawn(
			[
				process.execPath,
				"--eval",
				`
import { mock } from "bun:test";
import assert from "node:assert/strict";

mock.module("@/core", () => ({
	EditorCore: {
		getInstance: () => ({
			getHeadlessSession: () => ({
				describe: () => ({ projectId: "resume-race-proj" }),
			}),
			command: { historyLength: 0 },
			scenes: { forceNotify: () => {} },
			timeline: { forceNotify: () => {} },
		}),
	},
}));

const resumeRuntimeEntered = Promise.withResolvers();
const releaseResumeRuntime = Promise.withResolvers();
const approvalResolveEntered = Promise.withResolvers();
const releaseApprovalResolve = Promise.withResolvers();
const newEpoch1Entered = Promise.withResolvers();
const releaseNewEpoch1 = Promise.withResolvers();
const staleResumeCalls = [];
const staleRunCalls = [];

mock.module("@/lib/ai/agent-runtime", () => ({
	agentSessionIdForProject: (id) => "agent:" + id,
	getAgentStores: async () => ({ sessionStore: { load: async () => undefined } }),
	isHostToolUndoable: () => false,
	createProjectAgentRuntime: async (sessionId) => {
		if (sessionId === "agent:resume-race-proj") {
			resumeRuntimeEntered.resolve();
			await releaseResumeRuntime.promise;
			return {
				run(content) {
					staleRunCalls.push({ sessionId, content });
					throw new Error("stale run must not start");
				},
				resume(runId) {
					staleResumeCalls.push({ sessionId, runId });
					throw new Error("stale resume must not start");
				},
			};
		}
		if (sessionId === "agent:resume-race-proj#e1") {
			return {
				async *run(_content, _signal) {
					yield {
						v: 2,
						runId: "run-e1",
						seq: 1,
						ts: 1,
						type: "run_started",
						payload: { kind: "run_started", sessionId },
					};
					newEpoch1Entered.resolve();
					await releaseNewEpoch1.promise;
					yield {
						v: 2,
						runId: "run-e1",
						seq: 2,
						ts: 2,
						type: "run_completed",
						payload: { kind: "run_completed", reason: "response", iterations: 1 },
					};
				},
			};
		}
		if (sessionId === "agent:resume-race-proj#e2") {
			return {
				async resolveApproval() {
					approvalResolveEntered.resolve();
					await releaseApprovalResolve.promise;
				},
				resume(runId) {
					staleResumeCalls.push({ sessionId, runId });
					throw new Error("stale approval resume must not start");
				},
			};
		}
		return {
			async *run(_content, _signal) {
				yield {
					v: 2,
					runId: "run-e3",
					seq: 1,
					ts: 10,
					type: "run_started",
					payload: { kind: "run_started", sessionId },
				};
				yield {
					v: 2,
					runId: "run-e3",
					seq: 2,
					ts: 11,
					type: "run_completed",
					payload: { kind: "run_completed", reason: "response", iterations: 1 },
				};
			},
		};
	},
}));

const { useAgentStore } = await import(${JSON.stringify(storeUrl)});

// 1. Race clearChat against resumeUnfinishedRun awaiting createProjectAgentRuntime:
useAgentStore.setState({
	sessionEpoch: 0,
	status: "idle",
	unfinishedRunId: "run-old-interrupted",
	interruptedCause: "provider",
});
const resumePromise = useAgentStore.getState().resumeUnfinishedRun();
await resumeRuntimeEntered.promise;
const resumeController = useAgentStore.getState().abortController;
assert.ok(resumeController);

useAgentStore.getState().clearChat();
assert.equal(resumeController.signal.aborted, true);
assert.equal(useAgentStore.getState().sessionEpoch, 1);

const e1RunPromise = useAgentStore.getState().sendMessage("epoch 1 message");
await newEpoch1Entered.promise;
const e1Controller = useAgentStore.getState().abortController;

// Unblock the old runtime factory after clearChat + new run have started:
releaseResumeRuntime.resolve();
await resumePromise;

assert.equal(staleResumeCalls.length, 0);
assert.equal(staleRunCalls.length, 0);
assert.equal(useAgentStore.getState().status, "thinking");
assert.equal(useAgentStore.getState().activeRunId, "run-e1");
assert.equal(useAgentStore.getState().abortController, e1Controller);
assert.equal(useAgentStore.getState().unfinishedRunId, null);
assert.equal(useAgentStore.getState().messages.length, 1);

releaseNewEpoch1.resolve();
await e1RunPromise;
assert.equal(useAgentStore.getState().status, "idle");

// 2. Race clearChat against decideApproval awaiting resolveApproval:
useAgentStore.setState({
	sessionEpoch: 2,
	status: "idle",
	pendingApproval: { runId: "run-old-approval", toolCallId: "tc-old" },
});
const approvalPromise = useAgentStore.getState().decideApproval("allow");
await approvalResolveEntered.promise;
const approvalController = useAgentStore.getState().abortController;
assert.ok(approvalController);

useAgentStore.getState().clearChat();
assert.equal(approvalController.signal.aborted, true);
assert.equal(useAgentStore.getState().sessionEpoch, 3);

const e3RunPromise = useAgentStore.getState().sendMessage("epoch 3 message");
releaseApprovalResolve.resolve();
await Promise.all([approvalPromise, e3RunPromise]);

assert.equal(staleResumeCalls.length, 0);
assert.equal(useAgentStore.getState().pendingApproval, null);
assert.equal(useAgentStore.getState().unfinishedRunId, null);
assert.equal(useAgentStore.getState().messages.length, 1);
assert.equal(useAgentStore.getState().messages[0]?.content, "epoch 3 message");
`,
			],
			{ stdout: "pipe", stderr: "pipe", cwd: webRoot },
		);
		const [exitCode, stderr] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
		]);
		if (exitCode !== 0) throw new Error(stderr);
		expect(exitCode).toBe(0);
	});
});
