import {
	cancelMiniMaxTask,
	createMiniMaxTask,
	getMiniMaxTask,
	MiniMaxApiError,
	type MiniMaxTaskResponse,
} from "../minimax-h3-client";
import type {
	VideoGenerationRequest,
	VideoProviderAdapter,
	VideoReferenceInput,
	VideoTaskSnapshot,
} from "./types";

const H3_RATIOS: Record<string, true> = {
	"21:9": true,
	"16:9": true,
	"4:3": true,
	"1:1": true,
	"3:4": true,
	"9:16": true,
};
const H3_RESOLUTIONS: Record<string, true> = { "768P": true, "2K": true };
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;

export class MiniMaxH3ValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MiniMaxH3ValidationError";
	}
}

type MiniMaxContentItem =
	| { type: "text"; text: string }
	| {
			type: "image_url";
			image_url: { url: string };
			role: "first_frame" | "last_frame" | "reference_image";
	  }
	| {
			type: "video_url";
			video_url: { url: string };
			role: "reference_video";
	  }
	| {
			type: "audio_url";
			audio_url: { url: string };
			role: "reference_audio";
	  };

function buildReferenceItem(
	reference: VideoReferenceInput,
): MiniMaxContentItem {
	if (reference.role === "first_frame" || reference.role === "last_frame") {
		if (reference.kind !== "image") {
			throw new MiniMaxH3ValidationError(
				`${reference.role} requires an image reference.`,
			);
		}
		return {
			type: "image_url",
			image_url: { url: reference.dataUrl },
			role: reference.role,
		};
	}
	if (reference.kind === "image") {
		return {
			type: "image_url",
			image_url: { url: reference.dataUrl },
			role: "reference_image",
		};
	}
	if (reference.kind === "video") {
		return {
			type: "video_url",
			video_url: { url: reference.dataUrl },
			role: "reference_video",
		};
	}
	return {
		type: "audio_url",
		audio_url: { url: reference.dataUrl },
		role: "reference_audio",
	};
}

export function buildMiniMaxH3Payload(
	model: string,
	request: VideoGenerationRequest,
): Record<string, unknown> {
	if (!request.prompt.trim()) {
		throw new MiniMaxH3ValidationError("Prompt is required.");
	}
	if (request.prompt.length > 7000) {
		throw new MiniMaxH3ValidationError(
			"MiniMax H3 prompt exceeds 7000 characters.",
		);
	}
	if (
		!Number.isInteger(request.durationSeconds) ||
		request.durationSeconds < 4 ||
		request.durationSeconds > 15
	) {
		throw new MiniMaxH3ValidationError(
			"MiniMax H3 duration must be an integer from 4 to 15 seconds.",
		);
	}
	if (!H3_RESOLUTIONS[request.resolution]) {
		throw new MiniMaxH3ValidationError(
			"MiniMax H3 resolution must be 768P or 2K.",
		);
	}
	if (!H3_RATIOS[request.aspectRatio]) {
		throw new MiniMaxH3ValidationError(
			"MiniMax H3 aspect ratio is not supported.",
		);
	}

	const hasFrameMode = request.references.some(
		(reference) =>
			reference.role === "first_frame" || reference.role === "last_frame",
	);
	const hasReferenceMode = request.references.some(
		(reference) => reference.role === "reference",
	);
	if (hasFrameMode && hasReferenceMode) {
		throw new MiniMaxH3ValidationError(
			"MiniMax H3 cannot mix first/last frames with reference media.",
		);
	}

	const firstFrames = request.references.filter(
		(reference) => reference.role === "first_frame",
	).length;
	const lastFrames = request.references.filter(
		(reference) => reference.role === "last_frame",
	).length;
	if (
		firstFrames > 1 ||
		lastFrames > 1 ||
		(lastFrames === 1 && firstFrames !== 1)
	) {
		throw new MiniMaxH3ValidationError(
			"MiniMax H3 accepts at most one first frame and one paired last frame.",
		);
	}
	if (request.references.length > 12) {
		throw new MiniMaxH3ValidationError(
			"MiniMax H3 accepts at most 12 reference files.",
		);
	}

	const content: MiniMaxContentItem[] = [
		{ type: "text", text: request.prompt.trim() },
		...request.references.map(buildReferenceItem),
	];
	const payload = {
		model,
		content,
		duration: request.durationSeconds,
		resolution: request.resolution,
		ratio: hasFrameMode ? "adaptive" : request.aspectRatio,
	};
	if (
		new TextEncoder().encode(JSON.stringify(payload)).byteLength >
		MAX_REQUEST_BYTES
	) {
		throw new MiniMaxH3ValidationError(
			"MiniMax H3 request exceeds the 64 MB request-body limit.",
		);
	}
	return payload;
}

function normalizeMiniMaxTask(
	response: MiniMaxTaskResponse,
	taskId: string,
): VideoTaskSnapshot {
	const task = response.task;
	if (!task?.id || !task.status) {
		throw new MiniMaxApiError("MiniMax response is missing task details.");
	}
	return {
		taskId: task.id || taskId,
		status: task.status,
		...(task.content?.url ? { outputUrl: task.content.url } : {}),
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

export const minimaxH3Adapter: VideoProviderAdapter = {
	pollingDelaysMs: [10_000],

	async create(credentials, request, signal) {
		const response = await createMiniMaxTask({
			apiKey: credentials.apiKey,
			baseUrl: credentials.baseUrl,
			payload: buildMiniMaxH3Payload(credentials.model, request),
			signal,
		});
		if (!response.task_id) {
			throw new MiniMaxApiError("MiniMax response is missing task_id.");
		}
		return { taskId: response.task_id };
	},

	async get(credentials, taskId, signal) {
		return normalizeMiniMaxTask(
			await getMiniMaxTask({
				apiKey: credentials.apiKey,
				baseUrl: credentials.baseUrl,
				taskId,
				signal,
			}),
			taskId,
		);
	},

	async cancel(credentials, taskId, signal) {
		try {
			const response = await cancelMiniMaxTask({
				apiKey: credentials.apiKey,
				baseUrl: credentials.baseUrl,
				taskId,
				signal,
			});
			return (response.action ?? response.status) === "deleted"
				? "deleted"
				: "cancelled";
		} catch (error) {
			if (
				error instanceof MiniMaxApiError &&
				error.status === 400 &&
				/running|cannot be cancelled/i.test(error.message)
			) {
				return "not-cancellable";
			}
			throw error;
		}
	},
};
