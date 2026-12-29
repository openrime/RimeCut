import type { HostAgentTool } from "../annotations";
import { READ_ANNOTATIONS, APPROVAL_ANNOTATIONS } from "../annotations";
import { useGenaiTasksStore } from "@/stores/genai-tasks-store";
import { cancelRunningVideoTask } from "@/lib/genai/video/run-video-generation";
import type { ToolContext } from "../tool-context";
import { runVideoGeneration } from "@/lib/genai/video/run-video-generation";
import type { EditorCore } from "@/core";
import type { GenaiVideoTask } from "@/stores/genai-tasks-store";
import type { RunVideoGenerationArgs } from "@/lib/genai/video/run-video-generation";

export function savedVideoRetryArgs(
	prior: GenaiVideoTask,
	editor: EditorCore,
): RunVideoGenerationArgs {
	return {
		editor,
		prompt: prior.prompt,
		aspectRatio: prior.aspectRatio,
		resolution: prior.resolution,
		durationSeconds: prior.durationSeconds,
		provider: prior.provider,
		model: prior.model,
		references: prior.references ?? [],
		insertToTimeline: prior.insertToTimeline,
		startTimeSeconds: prior.startTimeSeconds,
	};
}

export interface GenaiVideoTaskRunner {
	runVideoGeneration: typeof runVideoGeneration;
	cancelRunningVideoTask: typeof cancelRunningVideoTask;
}

export function createGenaiTaskTools(
	ctx: ToolContext,
	runner: GenaiVideoTaskRunner = {
		runVideoGeneration,
		cancelRunningVideoTask,
	},
): HostAgentTool[] {
	return [
		{
			name: "get_genai_tasks",
			description:
				"List local image and video generation tasks and their status.",
			annotations: READ_ANNOTATIONS,
			parameters: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
			async execute() {
				const tasks = useGenaiTasksStore.getState().tasks.map((task) =>
					task.kind === "video"
						? {
								id: task.id,
								kind: task.kind,
								status: task.status,
								prompt: task.prompt,
								provider: task.provider,
								model: task.model,
								progressPercent: task.progressPercent,
								errorMessage: task.errorMessage,
								mediaAssetId: task.mediaAssetId,
							}
						: {
								id: task.id,
								kind: task.kind,
								status: task.status,
								prompt: task.prompt,
								model: task.model,
								progressPercent: task.progressPercent,
								errorMessage: task.errorMessage,
								mediaAssetIds: task.mediaAssetIds,
							},
				);
				return {
					success: true,
					message: "Generation tasks listed.",
					data: { tasks },
				};
			},
		},
		{
			name: "retry_genai_task",
			hostUndoable: (_args, result) =>
				typeof result?.data?.mediaId === "string",
			description:
				"Retry a failed or cancelled video task with its original provider, model and reference asset IDs.",
			annotations: APPROVAL_ANNOTATIONS,
			parameters: {
				type: "object",
				properties: { taskId: { type: "string", minLength: 1 } },
				required: ["taskId"],
				additionalProperties: false,
			},
			async execute(args) {
				const prior = useGenaiTasksStore
					.getState()
					.tasks.find((entry) => entry.id === args.taskId);
				if (
					!prior ||
					prior.kind !== "video" ||
					(prior.status !== "failed" && prior.status !== "cancelled")
				)
					return {
						success: false,
						message: "Only a failed or cancelled video task can be retried.",
					};
				const result = await runner.runVideoGeneration(
					savedVideoRetryArgs(prior, ctx.editor()),
				);
				return {
					success: true,
					message: "Generation retried with its saved request.",
					data: { ...result },
				};
			},
		},
		{
			name: "cancel_genai_task",
			description:
				"Request cancellation of a running provider video generation task.",
			annotations: APPROVAL_ANNOTATIONS,
			parameters: {
				type: "object",
				properties: { taskId: { type: "string", minLength: 1 } },
				required: ["taskId"],
				additionalProperties: false,
			},
			async execute(args) {
				const id = args.taskId as string;
				const task = useGenaiTasksStore
					.getState()
					.tasks.find((entry) => entry.id === id);
				if (!task)
					return { success: false, message: "Generation task not found." };
				if (
					task.kind !== "video" ||
					(task.status !== "queued" && task.status !== "running")
				)
					return {
						success: false,
						message: "Only an active video task can be cancelled.",
					};
				const result = await runner.cancelRunningVideoTask(id);
				if (result === "not-cancellable")
					return {
						success: false,
						message:
							"The provider does not support cancellation for this task.",
					};
				useGenaiTasksStore.getState().patch(id, { status: "cancelled" });
				return {
					success: true,
					message: "Cancellation requested.",
					data: { taskId: id, status: "cancelled" },
				};
			},
		},
	];
}
