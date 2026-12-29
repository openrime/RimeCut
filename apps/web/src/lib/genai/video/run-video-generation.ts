import type { EditorCore } from "@/core";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { insertGenaiVideoIntoTimeline } from "@/lib/genai/insert-video";
import { useGenaiSettingsStore } from "@/stores/genai-settings-store";
import { useGenaiTasksStore } from "@/stores/genai-tasks-store";
import type { VideoProviderId } from "./types";
import type { VideoGenerationRequest } from "./types";
import { getVideoProvider } from "./provider-registry";
import { pollVideoTask } from "./polling";

const activeVideoTasks = new Map<
	string,
	(signal?: AbortSignal) => Promise<"cancelled" | "not-cancellable">
>();

export async function cancelRunningVideoTask(
	id: string,
	signal?: AbortSignal,
): Promise<"cancelled" | "not-cancellable"> {
	return (await activeVideoTasks.get(id)?.(signal)) ?? "not-cancellable";
}

async function blobToDataUrl(blob: Blob): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const reader = new FileReader();
	reader.onload = () => resolve(reader.result as string);
	reader.onerror = () =>
		reject(reader.error ?? new Error("Failed to read media."));
	reader.readAsDataURL(blob);
	return promise;
}

function makeId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export interface VideoRunnerReference {
	mediaAssetId: string;
	role: "first_frame" | "last_frame" | "reference";
}

export interface RunVideoGenerationArgs {
	editor: EditorCore;
	prompt: string;
	aspectRatio: string;
	resolution: string;
	durationSeconds: number;
	references?: VideoRunnerReference[];
	provider?: VideoProviderId;
	model?: string;
	startTimeSeconds?: number;
	insertToTimeline?: boolean;
	onProgress?: (progress: number) => void;
}

export interface RunVideoGenerationResult {
	provider: VideoProviderId;
	model: string;
	providerTaskId: string;
	mediaId?: string;
	startTimeSeconds?: number;
}

export async function runVideoGeneration(
	args: RunVideoGenerationArgs,
): Promise<RunVideoGenerationResult> {
	const settings = useGenaiSettingsStore.getState();
	const provider = args.provider ?? settings.selectedVideoModel.provider;
	const credentials = settings.getVideoCredentials(provider);
	const model = args.model ?? credentials.model;
	if (!credentials.apiKey.trim()) {
		throw new Error(`${provider} API token is not configured.`);
	}

	const references = [] as VideoGenerationRequest["references"];
	const assets = args.editor.media.getAssets();
	for (const reference of args.references ?? []) {
		const asset = assets.find(
			(candidate) => candidate.id === reference.mediaAssetId,
		);
		if (!asset)
			throw new Error(`Reference media not found: ${reference.mediaAssetId}`);
		references.push({
			mediaAssetId: asset.id,
			kind: asset.type,
			role: reference.role,
			dataUrl: await blobToDataUrl(
				await mediaInputSourceAdapter.readBlob(asset.source),
			),
		});
	}

	const request: VideoGenerationRequest = {
		prompt: args.prompt,
		durationSeconds: args.durationSeconds,
		aspectRatio: args.aspectRatio,
		resolution: args.resolution,
		references,
	};
	const adapter = getVideoProvider(provider);
	const taskStore = useGenaiTasksStore.getState();
	const clientTaskId = makeId();
	const now = Date.now();
	taskStore.add({
		id: clientTaskId,
		kind: "video",
		provider,
		model,
		status: "queued",
		prompt: args.prompt,
		aspectRatio: args.aspectRatio,
		resolution: args.resolution,
		durationSeconds: args.durationSeconds,
		references: args.references ?? [],
		insertToTimeline: args.insertToTimeline !== false,
		startTimeSeconds: args.startTimeSeconds,
		createdAt: now,
		updatedAt: now,
		progressPercent: 15,
	});

	const credentialsForTask = { ...credentials, model };
	const controller = new AbortController();
	let remoteTaskId: string | undefined;
	activeVideoTasks.set(clientTaskId, async (signal) => {
		if (!remoteTaskId) {
			controller.abort();
			return "cancelled";
		}
		const result = await adapter.cancel(
			credentialsForTask,
			remoteTaskId,
			signal,
		);
		if (result === "not-cancellable") return result;
		controller.abort();
		return "cancelled";
	});
	try {
		const created = await adapter.create(
			credentialsForTask,
			request,
			controller.signal,
		);
		remoteTaskId = created.taskId;
		taskStore.patch(clientTaskId, {
			providerTaskId: created.taskId,
			status: "running",
			progressPercent: 30,
		});
		const final = await pollVideoTask({
			adapter,
			credentials: credentialsForTask,
			taskId: created.taskId,
			signal: controller.signal,
			onProgress: (snapshot) => {
				taskStore.patch(clientTaskId, {
					status: snapshot.status,
					progressPercent:
						snapshot.status === "queued"
							? 20
							: snapshot.status === "running"
								? 60
								: snapshot.status === "succeeded"
									? 100
									: undefined,
					errorMessage: snapshot.error?.message,
				});
				args.onProgress?.(
					snapshot.status === "queued"
						? 20
						: snapshot.status === "running"
							? 60
							: snapshot.status === "succeeded"
								? 100
								: 100,
				);
			},
		});
		if (final.status !== "succeeded") {
			const message =
				final.error?.message ?? `Task ended with ${final.status}.`;
			taskStore.patch(clientTaskId, {
				status: final.status,
				errorMessage: message,
			});
			throw new Error(message);
		}
		if (!final.outputUrl)
			throw new Error("Video provider returned no output URL.");

		const result: RunVideoGenerationResult = {
			provider,
			model,
			providerTaskId: created.taskId,
		};
		if (args.insertToTimeline !== false) {
			const inserted = await insertGenaiVideoIntoTimeline({
				editor: args.editor,
				provider,
				taskId: created.taskId,
				videoUrl: final.outputUrl,
				prompt: args.prompt,
				model,
				aspectRatio: args.aspectRatio,
				resolution: args.resolution,
				durationSeconds: args.durationSeconds,
				startTimeSeconds: args.startTimeSeconds,
			});
			result.mediaId = inserted.mediaId;
			result.startTimeSeconds = inserted.startTimeSeconds;
			taskStore.patch(clientTaskId, {
				status: "succeeded",
				mediaAssetId: inserted.mediaId,
				progressPercent: 100,
			});
		} else {
			taskStore.patch(clientTaskId, {
				status: "succeeded",
				progressPercent: 100,
			});
		}
		return result;
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") {
			taskStore.patch(clientTaskId, { status: "cancelled" });
			throw error;
		}
		const message =
			error instanceof Error ? error.message : "Video generation failed.";
		taskStore.patch(clientTaskId, { status: "failed", errorMessage: message });
		throw error instanceof Error ? error : new Error(message);
	} finally {
		activeVideoTasks.delete(clientTaskId);
	}
}
