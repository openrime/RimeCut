import { describe, expect, test } from "bun:test";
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
});
