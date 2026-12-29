import { expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { useGenaiTasksStore } from "@/stores/genai-tasks-store";
import { createToolContext } from "../../tool-context";
import {
	createGenaiTaskTools,
	type GenaiVideoTaskRunner,
	savedVideoRetryArgs,
} from "../genai-task-tools";

const emptyEditor = Object.create(null) as EditorCore;
const ctx = createToolContext(() => emptyEditor);

test("task tools expose panel video ledger state without credentials and retry the saved request", async () => {
	const retries: unknown[] = [];
	const runner: GenaiVideoTaskRunner = {
		cancelRunningVideoTask: async () => "cancelled",
		runVideoGeneration: async (args) => {
			retries.push(args);
			return {
				provider: "seedance",
				model: "m",
				providerTaskId: "new",
				taskId: "new-local",
			};
		},
	};
	useGenaiTasksStore.setState({
		tasks: [
			{
				id: "old",
				kind: "video",
				provider: "seedance",
				providerTaskId: "remote",
				model: "seedance-1",
				status: "failed",
				prompt: "prompt",
				aspectRatio: "16:9",
				resolution: "720p",
				durationSeconds: 5,
				insertToTimeline: false,
				startTimeSeconds: 42,
				references: [{ mediaAssetId: "asset", role: "first_frame" }],
				createdAt: 1,
				updatedAt: 2,
				errorMessage: "failed",
			},
		],
	});
	const tools = createGenaiTaskTools(ctx, runner);
	const list = await tools
		.find((tool) => tool.name === "get_genai_tasks")
		?.execute({});
	expect(JSON.stringify(list)).not.toContain("apiKey");
	expect(list).toMatchObject({
		data: { tasks: [{ id: "old", provider: "seedance", status: "failed" }] },
	});
	const prior = useGenaiTasksStore.getState().tasks[0];
	if (prior?.kind !== "video") throw new Error("video fixture was not stored");
	expect(savedVideoRetryArgs(prior, emptyEditor)).toMatchObject({
		prompt: "prompt",
		provider: "seedance",
		model: "seedance-1",
		insertToTimeline: false,
		startTimeSeconds: 42,
		references: [{ mediaAssetId: "asset", role: "first_frame" }],
	});
	const retried = await tools
		.find((tool) => tool.name === "retry_genai_task")
		?.execute({ taskId: "old" });
	expect(retried?.success).toBe(true);
	expect(retries).toHaveLength(1);
	expect(retries[0]).toMatchObject({
		insertToTimeline: false,
		startTimeSeconds: 42,
	});
});

test("unsupported provider cancellation is reported without falsely cancelling task", async () => {
	const runner: GenaiVideoTaskRunner = {
		cancelRunningVideoTask: async () => "not-cancellable",
		runVideoGeneration: async () => {
			throw new Error("runVideoGeneration not expected");
		},
	};
	useGenaiTasksStore.setState({
		tasks: [
			{
				id: "active",
				kind: "video",
				provider: "seedance",
				model: "seedance-1",
				status: "running",
				prompt: "prompt",
				aspectRatio: "16:9",
				resolution: "720p",
				durationSeconds: 5,
				createdAt: 1,
				updatedAt: 2,
			},
		],
	});
	const tools = createGenaiTaskTools(ctx, runner);
	const cancel = await tools
		.find((tool) => tool.name === "cancel_genai_task")
		?.execute({ taskId: "active" });
	expect(cancel?.success).toBe(false);
	expect(useGenaiTasksStore.getState().tasks[0]?.status).toBe("running");
});
