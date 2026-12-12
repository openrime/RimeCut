export type VideoProviderId = "seedance" | "minimax-h3";

export type VideoTaskStatus =
	| "queued"
	| "running"
	| "succeeded"
	| "failed"
	| "cancelled";

export const VIDEO_TASK_TERMINAL_STATUSES = [
	"succeeded",
	"failed",
	"cancelled",
] as const satisfies readonly VideoTaskStatus[];

export function isTerminalVideoTaskStatus(status: VideoTaskStatus): boolean {
	return (VIDEO_TASK_TERMINAL_STATUSES as readonly VideoTaskStatus[]).includes(
		status,
	);
}

export interface VideoCredentials {
	apiKey: string;
	baseUrl: string;
	model: string;
}

export interface VideoReferenceInput {
	mediaAssetId: string;
	kind: "image" | "video" | "audio";
	role: "first_frame" | "last_frame" | "reference";
	dataUrl: string;
}

export interface VideoGenerationRequest {
	prompt: string;
	durationSeconds: number;
	aspectRatio: string;
	resolution: string;
	references: VideoReferenceInput[];
}

export interface VideoTaskSnapshot {
	taskId: string;
	status: VideoTaskStatus;
	outputUrl?: string;
	error?: { code?: string; message: string };
}

export type VideoCancelResult = "cancelled" | "deleted" | "not-cancellable";

export interface VideoProviderAdapter {
	create(
		credentials: VideoCredentials,
		request: VideoGenerationRequest,
		signal?: AbortSignal,
	): Promise<{ taskId: string }>;
	get(
		credentials: VideoCredentials,
		taskId: string,
		signal?: AbortSignal,
	): Promise<VideoTaskSnapshot>;
	cancel(
		credentials: VideoCredentials,
		taskId: string,
		signal?: AbortSignal,
	): Promise<VideoCancelResult>;
	pollingDelaysMs: readonly number[];
}
