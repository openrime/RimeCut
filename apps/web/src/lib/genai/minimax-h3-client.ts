const PROXY_PATH = "/api/genai/proxy";

export class MiniMaxApiError extends Error {
	constructor(
		message: string,
		readonly status?: number,
		readonly providerType?: string,
		readonly providerCode?: string,
	) {
		super(message);
		this.name = "MiniMaxApiError";
	}
}

interface MiniMaxErrorBody {
	error?: {
		type?: string;
		message?: string;
		http_code?: string;
	};
}

export interface MiniMaxCreateResponse {
	task_id?: string;
}

export interface MiniMaxTaskResponse {
	task?: {
		id?: string;
		status?: "queued" | "running" | "succeeded" | "failed" | "cancelled";
		content?: { url?: string };
		error?: { code?: string; message?: string };
	};
}

export interface MiniMaxDeleteResponse {
	task_id?: string;
	action?: "cancelled" | "deleted";
	status?: "cancelled" | "deleted";
}

async function callMiniMaxProxy<T>(
	envelope: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<T> {
	const response = await fetch(PROXY_PATH, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(envelope),
		signal,
	});
	const text = await response.text();
	if (!response.ok) {
		let parsed: MiniMaxErrorBody | undefined;
		try {
			parsed = text ? (JSON.parse(text) as MiniMaxErrorBody) : undefined;
		} catch {
			parsed = undefined;
		}
		const message =
			parsed?.error?.message ||
			`MiniMax request failed (HTTP ${response.status})${text ? `: ${text}` : ""}`;
		throw new MiniMaxApiError(
			message,
			response.status,
			parsed?.error?.type,
			message.match(/\((\d+)\)\s*$/)?.[1],
		);
	}
	return (text ? JSON.parse(text) : {}) as T;
}

export async function createMiniMaxTask({
	apiKey,
	baseUrl,
	payload,
	signal,
}: {
	apiKey: string;
	baseUrl: string;
	payload: Record<string, unknown>;
	signal?: AbortSignal;
}): Promise<MiniMaxCreateResponse> {
	if (!apiKey.trim())
		throw new MiniMaxApiError("MiniMax API token is not set.");
	return callMiniMaxProxy<MiniMaxCreateResponse>(
		{ route: "minimax-create", baseUrl, apiKey, payload },
		signal,
	);
}

export async function getMiniMaxTask({
	apiKey,
	baseUrl,
	taskId,
	signal,
}: {
	apiKey: string;
	baseUrl: string;
	taskId: string;
	signal?: AbortSignal;
}): Promise<MiniMaxTaskResponse> {
	return callMiniMaxProxy<MiniMaxTaskResponse>(
		{ route: "minimax-get", baseUrl, apiKey, taskId },
		signal,
	);
}

export async function cancelMiniMaxTask({
	apiKey,
	baseUrl,
	taskId,
	signal,
}: {
	apiKey: string;
	baseUrl: string;
	taskId: string;
	signal?: AbortSignal;
}): Promise<MiniMaxDeleteResponse> {
	return callMiniMaxProxy<MiniMaxDeleteResponse>(
		{ route: "minimax-cancel", baseUrl, apiKey, taskId },
		signal,
	);
}
