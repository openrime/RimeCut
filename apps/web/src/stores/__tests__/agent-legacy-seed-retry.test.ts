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
