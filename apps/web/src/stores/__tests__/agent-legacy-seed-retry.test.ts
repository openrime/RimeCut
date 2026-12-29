import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("failed legacy history seed is visible and Retry imports the same messages into the captured session", async () => {
	// Exercise agent-store in an isolated Bun host so module-boundary mocks on
	// @/core and @/lib/ai/agent-runtime never leak into sibling tests under --parallel=1.
	const storeUrl = new URL("../agent-store.ts", import.meta.url).href;
	const webRoot = fileURLToPath(new URL("../../..", import.meta.url));
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
import { mock } from "bun:test";
import assert from "node:assert/strict";

let loads = 0;
const initializations = [];
const sessionStore = {
	load: async () => {
		loads += 1;
		if (loads === 1) throw new Error("legacy snapshot unavailable");
		return undefined;
	},
};
mock.module("@/core", () => ({
	EditorCore: {
		getInstance: () => ({
			getHeadlessSession: () => ({
				describe: () => ({ projectId: "legacy-project" }),
			}),
		}),
	},
}));
mock.module("@/lib/ai/agent-runtime", () => ({
	createProjectAgentRuntime: async (_id, options) => {
		initializations.push(options);
		return {};
	},
	agentSessionIdForProject: (id) => \`agent:\${id}\`,
	getAgentStores: async () => ({ sessionStore }),
	isHostToolUndoable: () => false,
}));
const { useAgentStore } = await import(${JSON.stringify(storeUrl)});
const history = {
	expertRole: "director",
	messages: [
		{ id: "legacy-user", role: "user", content: "keep me", createdAt: 1 },
	],
};
useAgentStore.getState().restoreHistory(history);
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(useAgentStore.getState().recoveryError, "legacy snapshot unavailable");
await useAgentStore.getState().recoverRunState();
assert.equal(useAgentStore.getState().recoveryError, null);
assert.equal(initializations.length, 1);
assert.equal(initializations[0]?.initialMessages?.[0]?.id, "legacy-user");
assert.equal(initializations[0]?.initialMessages?.[0]?.content, "keep me");
`,
		],
		{
			stdout: "pipe",
			stderr: "pipe",
			cwd: webRoot,
		},
	);
	const [exitCode, stderr] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
	]);
	if (exitCode !== 0) throw new Error(stderr);
	expect(exitCode).toBe(0);
});

test.each([
	"seed-success",
	"seed-failure",
	"stores",
	"load",
])("late project A Retry at %s preserves project B failed history and blocks sending", async (phase) => {
	const storeUrl = new URL("../agent-store.ts", import.meta.url).href;
	const webRoot = fileURLToPath(new URL("../../..", import.meta.url));
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
import { mock } from "bun:test";
import assert from "node:assert/strict";
let projectId = "A";
const loads = [];
const initializations = [];
let aLoads = 0, bLoads = 0, storeOpens = 0;
const phase = ${JSON.stringify(phase)};
const retryEntered = Promise.withResolvers();
const retryGate = Promise.withResolvers();
const sessionStore = {
	async load(id) {
		loads.push(id);
		if (id === "agent:A" && ++aLoads === 1) throw new Error("A seed failed");
		if (id === "agent:B" && ++bLoads === 1) throw new Error("B seed failed");
		if (phase === "load" && id === "agent:A" && aLoads === 3) {
			retryEntered.resolve(); await retryGate.promise;
			return { entries: [{ kind: "run_started", runId: "stale-A-run" }] };
		}
		return undefined;
	},
};
mock.module("@/core", () => ({
	EditorCore: { getInstance: () => ({ getHeadlessSession: () => ({ describe: () => ({ projectId }) }) }) },
}));
mock.module("@/lib/ai/agent-runtime", () => ({
	createProjectAgentRuntime: async (id, options) => {
		initializations.push({ id, options });
		if (id === "agent:A" && phase.startsWith("seed-")) {
			retryEntered.resolve(); await retryGate.promise;
			if (phase === "seed-failure") throw new Error("late A failure");
		}
		return {};
	},
	agentSessionIdForProject: id => "agent:" + id,
	getAgentStores: async () => {
		if (++storeOpens === 3 && phase === "stores") { retryEntered.resolve(); await retryGate.promise; }
		return { sessionStore };
	},
	isHostToolUndoable: () => false,
}));
const { useAgentStore } = await import(${JSON.stringify(storeUrl)});
function history(id) { return { expertRole: "director", messages: [{ id, role: "user", content: id, createdAt: 1 }] }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
useAgentStore.getState().restoreHistory(history("A-history"));
await tick();
assert.equal(useAgentStore.getState().recoveryError, "A seed failed");
const recoveringA = useAgentStore.getState().recoverRunState();
await retryEntered.promise;
projectId = "B";
useAgentStore.getState().restoreHistory(history("B-history"));
await tick();
assert.equal(useAgentStore.getState().recoveryError, "B seed failed");
retryGate.resolve(); await recoveringA;
assert.equal(useAgentStore.getState().recoveryError, "B seed failed");
assert.equal(useAgentStore.getState().messages[0].id, "B-history");
assert.equal(useAgentStore.getState().unfinishedRunId, null);
assert.equal(loads.filter(id => id === "agent:B").length, 1);
await useAgentStore.getState().sendMessage("must stay blocked");
assert.equal(initializations.length, 1);
await useAgentStore.getState().recoverRunState();
assert.equal(useAgentStore.getState().recoveryError, null);
assert.equal(initializations.length, 2);
assert.equal(initializations[1].id, "agent:B");
assert.equal(initializations[1].options.initialMessages[0].id, "B-history");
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
