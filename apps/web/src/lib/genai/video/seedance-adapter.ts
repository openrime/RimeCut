import {
	cancelSeedanceTask,
	createSeedanceTask,
	getSeedanceTask,
	type SeedanceContentItem,
	type SeedanceTaskResponse,
} from "../seedance-client";
import type {
	VideoGenerationRequest,
	VideoProviderAdapter,
	VideoTaskSnapshot,
} from "./types";

function buildSeedanceContent(
	request: VideoGenerationRequest,
): SeedanceContentItem[] {
	const content: SeedanceContentItem[] = [
		{ type: "text", text: request.prompt },
	];
	for (const reference of request.references) {
		if (reference.kind === "image") {
			content.push({
				type: "image_url",
				image_url: { url: reference.dataUrl },
				...(reference.role === "first_frame" || reference.role === "last_frame"
					? { role: reference.role }
					: {}),
			});
		} else if (reference.kind === "video") {
			content.push({
				type: "video_url",
				video_url: { url: reference.dataUrl },
			});
		}
	}
	return content;
}

function normalizeSeedanceTask(task: SeedanceTaskResponse): VideoTaskSnapshot {
	return {
		taskId: task.id,
		status: task.status,
		...(task.content?.video_url ? { outputUrl: task.content.video_url } : {}),
		...(task.error?.message
			? {
					error: {
						...(task.error.code ? { code: task.error.code } : {}),
						message: task.error.message,
					},
				}
			: {}),
	};
}

export const seedanceAdapter: VideoProviderAdapter = {
	pollingDelaysMs: [3_000, 3_000, 5_000, 5_000, 8_000, 12_000],

	async create(credentials, request, signal) {
		const result = await createSeedanceTask({
			apiKey: credentials.apiKey,
			baseUrl: credentials.baseUrl,
			model: credentials.model,
			content: buildSeedanceContent(request),
			ratio: request.aspectRatio,
			duration: request.durationSeconds,
			resolution: request.resolution as "720p" | "1080p",
			signal,
		});
		return { taskId: result.id };
	},

	async get(credentials, taskId, signal) {
		return normalizeSeedanceTask(
			await getSeedanceTask({
				apiKey: credentials.apiKey,
				baseUrl: credentials.baseUrl,
				taskId,
				signal,
			}),
		);
	},

	async cancel(credentials, taskId, signal) {
		await cancelSeedanceTask({
			apiKey: credentials.apiKey,
			baseUrl: credentials.baseUrl,
			taskId,
			signal,
		});
		return "cancelled";
	},
};
